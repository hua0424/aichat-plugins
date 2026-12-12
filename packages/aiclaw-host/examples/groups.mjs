import { fileURLToPath } from 'node:url';
import { channelExample, selection } from './channels.mjs';
import { waitFor } from '../test/host-fixture.mjs';

export async function groupExample(t) {
  const api = await channelExample(t, { preset: false });
  const { checked, group, create } = api;
  await create('first', selection());
  const change = (...args) => checked(group(...args));
  const gate = enabled => change('server', 'switch', { enabled });
  const preset = (...rooms) => change('owner', 'preset', { id: 'first', rooms });
  return { ...api, gate, preset, change };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let cleanup;
  try {
    const { w, client, group, change, gate, preset, card, finish } =
      await groupExample({ after: fn => { cleanup = fn; } });
    const target = { id: 'first', roomId: 'closed' };
    console.log('Default invitation', (await group('alice', 'invite', target)).status);
    await gate(true);
    await preset(target.roomId);
    await change('alice', 'invite', target);
    const main = client('closed');
    await main.configure('questions');
    await finish(await main.message('plain'));
    const plan = client('closed', 'plan');
    await plan.create(['alice', 'bob']);
    await plan.configure('standalone');
    const run = await client('closed', 'plan', 'bob').message('route');
    const question = await card(run.record);
    console.log('Shared channel', (await plan.read()).messages);
    await change('bob', 'leave', { roomId: 'closed' });
    await waitFor(() => w.events('direct', 'cancel').length, 'system revocation');
    console.log('Old answer', (await question.send(question.answer)).status);
    console.log('Main', (await main.read()).messages);
    await gate(false);
    console.log('Closed channel', (await plan.call('read')).status);
  } finally { await cleanup?.(); }
}
