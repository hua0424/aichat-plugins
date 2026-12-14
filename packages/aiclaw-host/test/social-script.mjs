import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { jpeg, png } from './image-script.mjs';

export const log = (path, event, data = {}) =>
  appendFileSync(join(process.env.HOME, path + '.jsonl'), JSON.stringify({ event, ...data }) + '\n');
export async function script(path, text, files, attempt, call, ask) {
  const image = { attempt, bytes: png, mime: 'image/png' };
  log(path, 'prompt', { text, attempt, image: files.length === 1 && png.equals(readFileSync(files[0].path)),
    env: Object.keys(process.env), available: !!call });
  if (!call) return;
  const envelope = join(process.env.HOME, 'envelope.json');
  if (existsSync(envelope) && text !== 'send-envelope' && text !== 'hold-envelope') return;
  const rooms = await call({ action: 'listRooms' });
  log(path, 'rooms', rooms);
  const team = rooms.rooms?.find(t => t.targetId);
  const here = rooms.rooms?.find(t => t.roomId === 'team' && !t.targetId && t.channelId === 'main');
  const dm = rooms.rooms?.find(t => t.roomId === 'dm' && t.channelId === 'main');
  const run = async (label, command) => {
    const result = await call(command);
    log(path, label, { result });
    return result;
  };
  const send = async (label, command) => {
    await run(label, command);
    await run('duplicate', command);
    await run('conflict', command.image ? { ...command, image: { ...image, bytes: jpeg, mime: 'image/jpeg' } }
      : { ...command, text: 'different' });
  };
  if (text === 'hold-envelope') {
    while (existsSync(envelope)) await delay(20);
    return;
  }
  if (text === 'send-envelope') {
    const body = JSON.parse(readFileSync(envelope, 'utf8'));
    for (const [label, target] of [['post', here], ['wake', team]])
      await run(label, { action: 'sendMessage', text: body, requestId: label + '-' + attempt, target });
    return;
  }
  if (text === 'wake-text' || text === 'wake-image') {
    await send('sent', { action: 'sendMessage', text: text.replace('wake-', 'reply-'),
      requestId: 'req-' + attempt, target: team });
    return;
  }
  if (text === 'reply-text') return { text: 'public reply' };
  if (text === 'reply-image') return { text: '', image };
  if (text === 'chain' || text === 'image-chain' || files.length) {
    const requestId = 'send-' + attempt;
    const cmd = text === 'chain' ? { action: 'sendMessage', text, target: team, requestId } :
      { action: 'sendImage', image, target: team, requestId };
    await run('sent', cmd);
    await run('duplicate', cmd);
    return;
  }
  if (text === 'ask' || text === 'twice') {
    log(path, 'refusal', { response: await ask() });
    await run('continued', { action: 'listRequests' });
    if (text === 'twice') await ask();
    return;
  }
  if (text === 'ask-peer' || text === 'twice-peer') {
    await run('sent', { action: 'sendMessage', text: text.split('-')[0], requestId: 'req-' + attempt, target: team });
    return;
  }
  if (text === 'friends') {
    await run('find', { action: 'findPeople', query: 'bo' });
    const offer = { action: 'requestFriend', to: 'carol', requestId: 'invite' };
    await run('invite', offer);
    await run('repeat', offer);
    await run('change', { ...offer, to: 'bob' });
    const { requests } = await run('requests', { action: 'listRequests' });
    for (const { invitation, from } of requests)
      await run('respond', { action: 'respondFriend', requestId: 'response-' + from, invitation, accept: from === 'bob' });
    return;
  }
  if (text === 'inspect') {
    for (const target of rooms.rooms.filter(t => !t.targetId))
      await run('read-' + target.roomId + '-' + target.channelId, { action: 'readMessages', target });
    return;
  }
  if (text === 'reject') {
    const command = { action: 'sendMessage', text: 'bad', requestId: 'bad', target: dm };
    for (const field of ['aiclawId', 'source', 'originMessageId', 'hop', 'generation', 'runId', 'senderId', 'voice'])
      await run('spoof', { ...command, [field]: 'first' });
    for (const field of [{ roomId: 'closed' }, { channelId: 'plan' }, { targetId: 'first' }, { grant: '0'.repeat(64) }]) {
      const target = { ...here, ...field };
      await run('denied', { ...command, target });
      await run('denied', { action: 'readMessages', target });
    }
    await run('bad-image', { action: 'sendImage', requestId: 'bad', target: here, image: { ...image, attempt: 'wrong' } });
    await run('blocked', { action: 'requestFriend', to: 'bob', requestId: 'block' });
    await run('find', { action: 'findPeople', query: 'bo' });
    return;
  }
  if (text === 'pause') {
    await delay(1200);
    await run('stale-read', { action: 'readMessages', target: here });
    await run('stale-text', { action: 'sendMessage', text: 'old', target: here, requestId: 'old' });
    await run('stale-image', { action: 'sendImage', image, target: here, requestId: 'old-image' });
    return;
  }
  await run('self', { action: 'sendMessage', target: dm, requestId: 'self', text: 'duplicate' });
  await run('self-image', { action: 'sendImage', target: dm, requestId: 'self-image', image });
  await send('text', { action: 'sendMessage', target: here, requestId: 'post-' + attempt, text: 'hello' });
  await send('image', { action: 'sendImage', target: here, requestId: 'photo-' + attempt, image });
  await run('read', { action: 'readMessages', target: here });
}
