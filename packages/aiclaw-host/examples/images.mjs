import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelExample, selection, protocol, groupProtocol } from './channels.mjs';
import { waitFor } from '../test/host-fixture.mjs';
import { png } from '../test/image-script.mjs';

export const images = 'aiclaw.mock.images.v1';
export async function imageExample(t) {
  const api = await channelExample(t, {
    images: true,
    prepare(w, settings, catalog) {
      settings.mockHost.images = true;
      settings.mockHost.oarRuntimes.push(new URL('../test/image-runtime.mjs', import.meta.url).href);
      const dir = join(w.root, 'node_modules', 'fixture-images');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', name: 'fixture-images',
        version: '1.0.0', exports: './index.js' }));
      writeFileSync(join(dir, 'index.js'), 'export { adapter } from ' +
        JSON.stringify(new URL('../test/image-direct.mjs', import.meta.url).href));
      settings.enabledAdapters.push({ id: 'example.images', package: 'fixture-images', version: '1.0.0' });
      catalog.runtime.direct = { adapterId: 'example.images', frameworkId: 'images' };
      catalog.runtime.builtin = { adapterId: 'aiclaw.oar', frameworkId: 'image-fixture' };
    },
  });
  const { w, checked } = api;
  function user(room = 'dm', channel = 'main', actor = 'alice', id = 'first') {
    const client = api.client(room, channel, actor, id);
    const upload = (body = png, mime = 'image/png') => fetch(
      w.mock.origin + '/api/v2/mock/channels/' + [id, room, channel, 'images'].join('/'), {
        method: 'PUT', headers: { Authorization: 'Bearer synthetic-' + actor, 'X-AIClaw-Channels': protocol,
          'X-AIClaw-Groups': groupProtocol, 'X-AIClaw-Images': images, 'Content-Type': mime }, body, duplex: 'half',
      });
    const stage = async (...args) => {
      const response = await upload(...args);
      if (response.status !== 201) throw Error('Image ingress ' + response.status);
      return response.json();
    };
    const submit = async (text, attachments, commandId = 'cmd-' + randomUUID()) => {
      const body = { ...await client.stamp(), text, ...(room === 'dm' ? {} : { mentions: [id] }),
        images: attachments.map(item => item.attachmentId) };
      const result = await checked(client.call('message', body, commandId), 202);
      const record = w.mock.deliveries.get(result.deliveryId);
      await waitFor(() => record.runId, 'image grant');
      return { ...result, record, repeat: () => client.call('message', body, commandId) };
    };
    const readImage = (event, reader = w.mock.channelReader(id, room, channel, 'synthetic-' + actor), version = images) =>
      fetch(w.mock.origin + '/api/v2/mock/messages/' + event.messageId + '/attachments/' +
        event.attachment.attachmentId + '/content', { headers: { Authorization: 'Bearer ' + reader, 'X-AIClaw-Protocol': version } });
    return { ...client, upload, stage, submit, readImage };
  }
  return { ...api, user };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let cleanup;
  try {
    const { create, user, finish } = await imageExample({ after: fn => { cleanup = fn; } });
    await create('first', selection());
    const client = user();
    for (const runtime of ['direct', 'builtin']) {
      await client.configure(runtime, 'private');
      const run = await client.submit('draw', [await client.stage()]);
      await finish(run);
      const response = await client.readImage(run.record.event);
      console.log(runtime, run.record.final.pointer, response.status, (await response.bytes()).length);
      await client.reset();
    }
  } finally { await cleanup?.(); }
}
