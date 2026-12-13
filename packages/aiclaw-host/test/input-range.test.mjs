import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { selection } from '../examples/channels.mjs';
import { imageExample, images } from '../examples/images.mjs';
import { sha, waitFor, world } from './host-fixture.mjs';
import { largePng } from './image-script.mjs';

const bytes = await buffer(largePng(100));
// Backdate registration on the mock clock. The current 24h login must still
// be valid when the 72h object reaches expiry.
const age = 60 * 3600_000;
const ttl = 72 * 3600_000;

async function single(t) {
  const w = await world(t);
  w.config(w.configPath, { enabledAdapters: [w.installEcho()],
    aiclawV2: w.base({ adapterId: 'example.echo', frameworkId: 'echo', model: 'echo' }) });
  await w.start().ready();
  // Keep the Host waiting for a newer profile while probing the HTTP route.
  const deadline = w.now() + 60_000;
  w.tick(-age);
  const record = w.mock.trigger({ deliveryId: 'picture', configVersion: '2', deadline, media: { bytes } });
  w.tick(age);
  await w.waitDelivery('picture', entry => entry.runId);
  return { w, record, meta: record.attachment, headers: {} };
}

async function multiple(t) {
  const { w, create, user } = await imageExample(t);
  await create('first', selection());
  const c = user();
  await c.configure('direct', 'private');
  w.tick(-age);
  const meta = await c.stage(bytes);
  w.tick(age);
  const pause = Promise.withResolvers();
  let held = false;
  w.mock.faults.beforeImageRead = () => {
    if (!held) { held = true; return pause.promise; }
  };
  try {
    const { record } = await c.submit('inspect', [meta]);
    await waitFor(() => held, 'initial GET');
    return { w, record, meta, release: pause.resolve, headers: { 'X-AIClaw-Images': images,
      'X-Run-Id': record.runId, 'X-Trigger-Digest': sha(JSON.stringify(record.input)),
      'X-Connection-Epoch': w.mock.sockets.get('first').epoch } };
  } catch (error) { pause.resolve(); throw error; }
}

function client({ w, record, meta, headers }) {
  const token = w.mock.tokenFor(record.input.targetAiclawId);
  return async (method, range, extra = {}, id = meta.attachmentId) => {
    const path = '/api/v2/plugin/deliveries/' + record.input.deliveryId + '/attachments/' + id + '/content';
    const incoming = channel('http.server.request.start');
    let fields;
    const capture = ({ request }) => {
      if (request.url === path) fields = request.rawHeaders.filter((_, i, raw) =>
        i % 2 === 1 && raw[i - 1].toLowerCase() === 'range');
    };
    if (Array.isArray(range)) incoming.subscribe(capture);
    try {
      const res = await new Promise((resolve, reject) => {
        request(w.mock.origin + path, { method, headers: { Authorization: 'Bearer ' + token, ...headers,
          ...(range !== undefined && { Range: range }), ...extra } }, resolve).on('error', reject).end();
      });
      const body = await buffer(res);
      if (Array.isArray(range)) assert.deepEqual(fields, range, 'two distinct Range fields at server ingress');
      return { status: res.statusCode, headers: res.headers, body };
    } finally {
      if (Array.isArray(range)) incoming.unsubscribe(capture);
    }
  };
}

const huge = '9'.repeat(400);
const ignored = [undefined, '', 'bytes=8-3', 'bytes=100-99', 'bytes=9007199254740993-9007199254740992',
  'bytes=-', 'bytes=+1-2', 'bytes=0-1x', 'bytes=1.5-3', 'bytes=1 -2', 'Bytes=0-1', 'items=0-2',
  'bytes=2-3,5-6', ['bytes=1-2', 'bytes=1-2'], ['bytes=1-2', 'bytes=3-4']];
const unsatisfied = ['bytes=100-', 'bytes=100-100', 'bytes=' + huge + '-', 'bytes=-0'];
const partial = [['bytes=98-', 98, 99], ['bytes=98-' + huge, 98, 99], ['bytes=-3', 97, 99],
  ['bytes=-' + huge, 0, 99], ['bytes=000-000', 0, 0], ['bytes=1-7', 1, 7]];
const codes = { 401: 'AUTH_EXPIRED', 404: 'ATTACHMENT_NOT_FOUND', 410: 'ATTACHMENT_EXPIRED',
  416: 'RANGE_NOT_SATISFIABLE', 503: 'ATTACHMENT_UNAVAILABLE' };

function check({ status, headers, body }, method, expected, start = 0, end = 99) {
  assert.equal(status, expected);
  assert.equal(headers['cache-control'], 'private, no-store');
  const requestId = headers['x-request-id'];
  assert.ok(requestId);
  if (method === 'HEAD') assert.equal(body.length, 0);
  if (expected < 400) {
    assert.equal(headers['accept-ranges'], 'bytes');
    assert.equal(headers['content-type'], 'image/png');
    assert.equal(headers['content-length'], String(end - start + 1));
    assert.equal(headers['content-range'], expected === 206 ? `bytes ${start}-${end}/100` : undefined);
    if (method === 'GET') assert.deepEqual(body, bytes.subarray(start, end + 1));
    return;
  }
  assert.equal(headers['content-range'], expected === 416 ? 'bytes */100' : undefined);
  for (const key of ['accept-ranges', 'content-disposition', 'x-image-state', 'x-content-sha256'])
    assert.equal(headers[key], undefined);
  assert.match(headers['content-type'], /^application\/json\b/);
  if (method === 'HEAD') {
    assert.notEqual(headers['content-length'], '100');
    return;
  }
  if (headers['content-length']) assert.equal(headers['content-length'], String(body.length));
  const data = JSON.parse(body);
  const message = data.error.message;
  assert.equal(typeof message, 'string');
  assert.ok(message.trim());
  assert.deepEqual(data, { requestId, error: { code: codes[expected], message } });
}

for (const setup of [single, multiple]) {
  test(setup.name + ' input GET/HEAD ranges, access, expiry and storage failures', async t => {
    const fixture = await setup(t);
    const { w, record, meta } = fixture;
    const read = client(fixture);
    const both = async (status, extra, id) => {
      for (const method of ['GET', 'HEAD']) check(await read(method, 'bytes=100-', extra, id), method, status);
    };
    try {
      assert.equal(Date.parse(meta.expiresAt), w.now() + ttl - age);
      w.tick(ttl - age - 1);
      for (const range of ignored) check(await read('GET', range), 'GET', 200);
      for (const range of unsatisfied) check(await read('GET', range), 'GET', 416);
      for (const [range, start, end] of partial) check(await read('GET', range), 'GET', 206, start, end);
      for (const range of [...ignored, ...unsatisfied, ...partial.map(([range]) => range)])
        check(await read('HEAD', range), 'HEAD', 200);

      await both(401, { Authorization: 'Bearer invalid' });
      await both(404, {}, 'unbound');
      if (setup === multiple) {
        for (const header of Object.keys(fixture.headers)) await both(404, { [header]: 'wrong' });
        record.final = {};
        await both(404);
        delete record.final;
      }
      const file = join(w.mock.store.dir, 'input-' + meta.attachmentId);
      if (setup === multiple) rmSync(file);
      else delete record.media;
      check(await read('GET', 'bytes=100-'), 'GET', 416);
      check(await read('HEAD', 'bytes=100-'), 'HEAD', 503);
      for (const method of ['GET', 'HEAD']) check(await read(method, 'bytes=98-'), method, 503);
      const restore = value => {
        if (setup === multiple) writeFileSync(file, value);
        else record.media = { bytes: value };
      };
      restore(bytes.subarray(1));
      for (const method of ['GET', 'HEAD']) check(await read(method, 'bytes=98-'), method, 503);
      restore(bytes);
      check(await read('GET'), 'GET', 200);
      w.mock.faults.beforeImageRead = () => { record.revoked = true; };
      for (const method of ['GET', 'HEAD']) {
        check(await read(method, 'bytes=98-'), method, 404);
        record.revoked = false;
      }
      delete w.mock.faults.beforeImageRead;
      w.tick(1);
      await both(410);
      record.revoked = true;
      await both(404);
      w.tick(12 * 3600_000);
      await both(401);
      assert.equal(w.events(setup === multiple ? 'direct' : 'echo', 'prompt').length, 0);
    } finally { fixture.release?.(); }
  });
}
