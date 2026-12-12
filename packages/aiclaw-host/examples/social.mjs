import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelExample, selection } from './channels.mjs';
import { waitFor } from '../test/host-fixture.mjs';

export const protocol = 'aiclaw.mock.social.v1';
export async function socialExample(t, runtime, enabled = true) {
  const api = await channelExample(t, {
    social: true, images: true,
    prepare(w, settings, catalog) {
      settings.mockHost.images = true;
      settings.mockHost.social = enabled;
      settings.mockHost.oarRuntimes.push(new URL('../test/social-runtime.mjs', import.meta.url).href);
      const dir = join(w.root, 'node_modules', 'fixture-social');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', name: 'fixture-social',
        version: '1.0.0', exports: './index.js' }));
      writeFileSync(join(dir, 'index.js'), 'export { adapter } from ' +
        JSON.stringify(new URL('../test/social-direct.mjs', import.meta.url).href));
      settings.enabledAdapters.push({ id: 'example.social', package: 'fixture-social', version: '1.0.0' });
      catalog.runtime.direct = { adapterId: 'example.social', frameworkId: 'social' };
      catalog.runtime.builtin = { adapterId: 'aiclaw.oar', frameworkId: 'social-fixture' };
    },
  });
  const { w, client } = api;
  for (const id of ['first', 'second']) {
    await api.create(id, selection());
    await client('team', 'main', 'alice', id).configure(runtime);
  }
  const dm = client();
  await dm.configure(runtime);
  async function chain(text) {
    const root = await dm.message(text);
    const rows = () => w.mock.social.messages().filter(r => r.origin === root.record.input.message.messageId);
    for (let i = 0; i < 5; i++)
      await waitFor(() => rows()[i] && (!i || w.mock.deliveries.get(rows()[i - 1].deliveryId)?.final), 'hop ' + (i + 1));
    await api.finish(root);
    return rows().map(r => ({ hop: r.hop, from: r.from, target: r.targetId, image: !!r.image,
      wakes: Number(!!w.mock.deliveries.get(r.deliveryId)?.runId) }));
  }
  return { ...api, dm, chain };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const runtime of ['direct', 'builtin']) {
    let cleanup;
    try {
      const { chain } = await socialExample({ after: fn => { cleanup = fn; } }, runtime);
      for (const text of ['chain', 'image-chain']) console.log(runtime, text, await chain(text));
    } finally { await cleanup?.(); }
  }
}
