import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareTurnInput } from '../src/core/turn-input-loader.js';
import {
  AttachmentDownloadError,
  type BotTrigger,
  type DeliveryContextResponse,
  type HostServerPort,
  type MixedAttachment,
} from '../src/ports/host-server-port.js';

function image(attachmentId: string): MixedAttachment {
  return { attachmentId, kind: 'IMAGE', contentType: 'image/png', byteSize: 1, fileName: '../a.png' };
}

function fixture(t: TestContext, quoted: string[] = [], current: string[] = []) {
  // node --test isolates this file in its own process. Inspect only this test's input directories.
  const root = mkdtempSync(join(tmpdir(), 'loader-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const { signal } = controller;
  const trigger: BotTrigger = {
    deliveryId: 'd', botId: 'bot', ownerAccountId: 'owner', triggerUserId: 'user',
    roomId: 'room', scope: { kind: 'group', groupId: 'room' }, frameworkId: 'claude',
    modelId: null, persona: null, reasoningEffort: null, contextGeneration: '1',
    connectionEpoch: 'epoch', handoverDeadline: new Date().toISOString(),
    message: {
      messageId: 'msg', senderId: 'user', seq: '17', committedAt: new Date().toISOString(),
      kind: 'MIXED', body: { text: 'hello', attachments: current.map(image) },
    },
  };
  const context: DeliveryContextResponse = {
    deliveryId: 'd', roomId: 'room', roomName: 'group', roomType: 'GROUP',
    botId: 'bot', botDisplayName: 'Bot', triggerSenderId: 'user', triggerSenderDisplayName: 'User',
    triggerMessageSeq: '17', effectiveAfterSeq: '12', targetMemberEpoch: '1',
    promptTemplate: '{{quotedMessage}}\n{{currentMessage}}', contextMessages: [],
    quotedMessage: quoted.length ? {
      messageId: 'quote', seq: '15', senderId: 'friend', senderType: 'HUMAN',
      senderDisplayName: 'Friend', committedAt: new Date().toISOString(), inReplyTo: null,
      kind: 'MIXED', body: { attachments: quoted.map(image) },
    } : null,
  };
  const downloads: string[] = [];
  const server: Pick<HostServerPort, 'fetchDeliveryContext' | 'downloadAttachment'> = {
    async fetchDeliveryContext(id, after, passedSignal) {
      assert.equal(id, trigger.deliveryId);
      assert.equal(after, 12);
      assert.equal(passedSignal, signal);
      return context;
    },
    async downloadAttachment(id, attachmentId, path, passedSignal) {
      assert.equal(id, trigger.deliveryId);
      assert.equal(passedSignal, signal);
      assert.equal(dirname(dirname(path)), root);
      assert.match(basename(dirname(path)), /^aichat-input-/);
      downloads.push(attachmentId);
      writeFileSync(path, 'x');
    },
  };
  const prepare = () => prepareTurnInput({ server, trigger, afterSeq: 12, signal, logger: () => {} });
  return { server, controller, prepare, context, downloads, dirs: () => readdirSync(root) };
}

test('#637 incremental context with no files never allocates an input directory', async t => {
  const { prepare, context, dirs } = fixture(t);
  const input = await prepare();
  assert.equal(input.deliveryContext, context);
  assert.match(input.rendered.prompt, /hello/);
  assert.deepEqual(dirs(), []);
  input.cleanup();
});

test('#637 context failure and pre-cancellation do not start downloads or leave directories', async t => {
  const { prepare, server, controller, downloads, dirs } = fixture(t, ['quote'], ['file']);
  const error = new Error('context unavailable');
  server.fetchDeliveryContext = async () => { throw error; };
  await assert.rejects(prepare(), error);
  controller.abort();
  await assert.rejects(prepare(), { name: 'AbortError' });
  assert.deepEqual(downloads, []);
  assert.deepEqual(dirs(), []);
});

test('#637 a context response racing cancellation cannot start downloads', async t => {
  const { prepare, server, context, controller, downloads, dirs } = fixture(t, ['quote'], ['file']);
  server.fetchDeliveryContext = async () => {
    controller.abort();
    return context;
  };
  await assert.rejects(prepare(), { name: 'AbortError' });
  assert.deepEqual(downloads, []);
  assert.deepEqual(dirs(), []);
});

test('#637 only missing quoted items degrade, safe ordered files live until caller cleanup', async t => {
  const { server, prepare, dirs, downloads } = fixture(t, ['gone', '../safe', 'missing'], ['../safe']);
  const download = server.downloadAttachment;
  server.downloadAttachment = async (...args) => {
    await download(...args);
    if (args[1] === 'gone') throw new AttachmentDownloadError(410, 'ATTACHMENT_EXPIRED');
    if (args[1] === 'missing') throw new AttachmentDownloadError(404, 'ATTACHMENT_NOT_FOUND');
  };
  const { rendered, cleanup } = await prepare();
  assert.equal(rendered.prompt.match(/附件已过期\/不可用/g)?.length, 2);
  assert.deepEqual(downloads, ['gone', '../safe', 'missing', '../safe']);
  assert.deepEqual(rendered.images.map(file => basename(file.path)), [
    'quoted-2-___safe-a.png', 'current-1-___safe-a.png',
  ]);
  assert.equal(dirs().length, 1);
  cleanup();
  assert.deepEqual(dirs(), []);
});

for (const error of [
  new AttachmentDownloadError(503, 'ATTACHMENT_DOWNLOAD_FAILED'),
  new DOMException('stopped', 'AbortError'),
  Object.assign(new AttachmentDownloadError(410, 'ATTACHMENT_EXPIRED'), { name: 'AbortError' }),
]) {
  test(`#637 quoted ${error.name} (${error.message}) aborts preparation and removes partial files`, async t => {
    const { server, prepare, dirs, downloads } = fixture(t, ['ok', 'broken'], ['later']);
    const download = server.downloadAttachment;
    server.downloadAttachment = async (...args) => {
      await download(...args);
      if (args[1] === 'broken') throw error;
    };
    await assert.rejects(prepare(), caught => caught === error);
    assert.deepEqual(downloads, ['ok', 'broken']);
    assert.deepEqual(dirs(), []);
  });
}

test('#637 even a 404 on the second current file fails the entire turn and cleans both sets', async t => {
  const { server, prepare, dirs, downloads } = fixture(t, ['quote'], ['one', 'two', 'three']);
  const download = server.downloadAttachment;
  server.downloadAttachment = async (...args) => {
    await download(...args);
    if (args[1] === 'two') throw new AttachmentDownloadError(404, 'ATTACHMENT_NOT_FOUND');
  };
  await assert.rejects(prepare(), { status: 404 });
  assert.deepEqual(downloads, ['quote', 'one', 'two']);
  assert.deepEqual(dirs(), []);
});

for (const stage of ['quoted', 'current']) {
  test(`#637 cancellation wins over a ${stage} download completion or unavailable response`, async t => {
    const { server, prepare, controller, dirs, downloads } = fixture(t, ['quoted'], ['current']);
    const download = server.downloadAttachment;
    server.downloadAttachment = async (...args) => {
      await download(...args);
      if (args[1] !== stage) return;
      controller.abort();
      if (stage === 'quoted') throw new AttachmentDownloadError(410, 'ATTACHMENT_EXPIRED');
    };
    await assert.rejects(prepare(), { name: 'AbortError' });
    assert.deepEqual(downloads, stage === 'quoted' ? ['quoted'] : ['quoted', 'current']);
    assert.deepEqual(dirs(), []);
  });
}

test('#637 render failure after both downloads removes the input directory before rejection', async t => {
  const { context, prepare, dirs, downloads } = fixture(t, ['quoted'], ['current']);
  Object.defineProperty(context, 'promptTemplate', { get() { throw new Error('render failed'); } });
  await assert.rejects(prepare(), /render failed/);
  assert.deepEqual(downloads, ['quoted', 'current']);
  assert.deepEqual(dirs(), []);
});
