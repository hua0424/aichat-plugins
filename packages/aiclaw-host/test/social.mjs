import { createHash, randomUUID } from 'node:crypto';
import { exact } from './history-rpc.mjs';
import { imageProtocol, imageHeader } from './images.mjs';

export const socialProtocol = 'aiclaw.mock.social.v1';
export const socialHeader = req => ['x-aiclaw-social', 'content-type'].every(
  k => req.headersDistinct[k]?.length === 1) && req.headers['x-aiclaw-social'] === socialProtocol;
const alias = s => typeof s === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(s);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const forbidden = { error: 'FORBIDDEN' };
const conflict = { error: 'REQUEST_CONFLICT' };

export function validCommand(call, upload = false) {
  const keys = (...fields) => exact(call, ['action', ...fields]);
  const target = call?.target;
  const scoped = target && exact(target, ['roomId', 'channelId', 'grant', ...(Object.hasOwn(target, 'targetId') ? ['targetId'] : [])]) &&
    alias(target.roomId) && alias(target.channelId) && (!Object.hasOwn(target, 'targetId') || alias(target.targetId)) &&
    typeof target.grant === 'string' && /^[a-f0-9]{64}$/.test(target.grant);
  if (upload) return call?.action === 'sendImage' && keys('requestId', 'target') && alias(call.requestId) && !!scoped;
  switch (call?.action) {
    case 'findPeople': return keys('query') && alias(call.query);
    case 'listRooms':
    case 'listRequests': return keys();
    case 'requestFriend': return keys('requestId', 'to') && alias(call.requestId) && alias(call.to);
    case 'respondFriend': return keys('requestId', 'invitation', 'accept') && alias(call.requestId) &&
      typeof call.invitation === 'string' && /^[a-f0-9-]{36}$/.test(call.invitation) && typeof call.accept === 'boolean';
    case 'readMessages': return keys('target') && !!scoped;
    case 'sendMessage': return keys('requestId', 'target', 'text') && alias(call.requestId) && !!scoped &&
      typeof call.text === 'string' && !!call.text.trim() && call.text.isWellFormed() && Buffer.byteLength(call.text) <= 262144;
    default: return false;
  }
}

// Single writer. A receipt IS the friendship transition or message. Dispatch is
// attempted once after commit. Neither recovery nor a lost HTTP reply can wake twice.
export function socialApi({ db, auth, groups, images, users, instances, sockets, current, request, trigger,
  deliveries, commands, channels, key, json, faults, groupState }) {
  db.exec('CREATE TABLE IF NOT EXISTS social (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO social VALUES (?,?)');
  const rows = new Map(db.prepare('SELECT * FROM social ORDER BY rowid').all().map(r => [r.id, JSON.parse(r.data)]));
  const receiptKey = (id, requestId) => JSON.stringify([id, requestId]);
  const all = () => [...rows.values()];
  const messages = () => all().filter(r => r.messageId);
  const humanId = id => Object.hasOwn(auth.users, id);
  const bot = id => instances.get(id)?.managed && instances.get(id).active && !humanId(id);
  const relation = (a, b) => a !== b && (bot(a) || humanId(a)) && (bot(b) || humanId(b)) && groups.contact(a, b);
  const pair = (r, a, b) => (r.from === a && r.to === b) || (r.to === a && r.from === b);
  function save(row) {
    insert.run(row.key, JSON.stringify(row));
    rows.set(row.key, row);
    return row.result;
  }
  function privateRooms(id) {
    const rooms = auth.rooms.filter(r => r.kind === 'private' && r.id === id && r.members.length === 1)
      .map(r => ({ roomId: r.roomId, peer: r.members[0] }));
    for (const row of rows.values()) {
      if (!row.result.accepted || ![row.from, row.to].includes(id)) continue;
      const other = row.from === id ? row.to : row.from;
      if (humanId(other)) rooms.push({ roomId: row.roomId, peer: other });
    }
    return rooms.filter(r => relation(id, r.peer));
  }
  const peer = (id, roomId) => privateRooms(id).find(r => r.roomId === roomId)?.peer;
  function friends(from, call, runId) {
    const { action, requestId, invitation } = call;
    if (action === 'findPeople') return { people: [...Object.keys(auth.users), ...instances.keys()].filter(
      id => id.includes(call.query) && relation(from, id)) };
    const answered = new Set(all().map(r => r.answerTo));
    const pending = all().filter(r => r.result.invitation && !answered.has(r.result.invitation) &&
      r.contact === relation(r.from, r.to));
    if (action === 'listRequests') return { requests: pending.filter(r => r.to === from)
      .map(r => ({ from: r.from, invitation: r.result.invitation })) };
    const offer = all().find(r => invitation && r.result.invitation === invitation && r.to === from);
    const to = action === 'requestFriend' ? call.to : offer?.from;
    const contact = relation(from, to);
    if (!contact || (!bot(from) && !bot(to)) || (offer && offer.contact !== relation(to, from))) return forbidden;
    const row = { key: receiptKey(from, requestId), digest: hash([runId, call]), from, to, contact };
    const old = rows.get(row.key);
    if (old) return old.digest === row.digest && old.contact === contact ? old.result : conflict;
    if (offer) {
      if (!pending.includes(offer)) return conflict;
      return save({ ...row, answerTo: invitation, roomId: 'friend-' + invitation, result: { accepted: call.accept } });
    }
    if (pending.some(r => pair(r, from, to)) || all().some(r => r.result.accepted && pair(r, from, to)) ||
        privateRooms(bot(from) ? from : to).some(r => r.peer === (bot(from) ? to : from))) return conflict;
    return save({ ...row, result: { invitation: randomUUID() } });
  }
  async function human(req, res, reply) {
    const id = users.get(req.headers.authorization);
    if (!id || req.headersDistinct.authorization?.length !== 1 || instances.has(id) || !socialHeader(req) || req.method !== 'POST' ||
        req.headers['content-type'] !== 'application/json') return reply(403, 'FORBIDDEN');
    const call = await json(req, 4096);
    if (!validCommand(call) || !['requestFriend', 'respondFriend', 'listRequests'].includes(call.action))
      return reply(400, 'INVALID_ARGUMENT');
    return reply(200, friends(id, call));
  }

  // Only group main is shared between instances in channels.v1. Identically
  // named private rooms and subchannels remain separate.
  function seat(id, room, channel) {
    if (!bot(id)) return;
    if (groups.link(id, room)) return groups.seat(id, room, channel);
    const other = peer(id, room);
    if (other && (channel === 'main' || channels.get(key(id, room, channel))?.includes(other)))
      return hash([room, channel, relation(id, other)]);
  }
  function route(id, { roomId, channelId, targetId }) {
    const source = seat(id, roomId, channelId);
    if (!source || !targetId) return source;
    const dest = groups.seat(targetId, roomId, channelId);
    const contact = relation(id, targetId);
    if (channelId === 'main' && groups.link(id, roomId) && bot(targetId) && dest && contact)
      return hash([source, dest, contact]);
  }
  function generation(id, room, channel) {
    const scope = key(id, room, channel);
    return [...commands.values()].findLast(c => c.key === scope && c.body?.state)?.body.state.generation ?? '1';
  }
  function grant(id, runId, target, access) {
    const { roomId, channelId, targetId } = target;
    return hash([runId, access, generation(id, roomId, channelId),
      targetId && generation(targetId, roomId, channelId)]);
  }
  function listRooms(id, runId) {
    const rooms = [];
    const add = target => {
      const access = route(id, target);
      if (access) rooms.push({ ...target, grant: grant(id, runId, target, access) });
    };
    const roomIds = auth.rooms.filter(r => r.id === id && r.kind === 'group').map(r => r.roomId)
      .concat(privateRooms(id).map(r => r.roomId));
    for (const roomId of roomIds) {
      add({ roomId, channelId: 'main' });
      for (const k of channels.keys()) {
        const [owner, room, channelId] = JSON.parse(k);
        if (owner === id && room === roomId) add({ roomId, channelId });
      }
      for (const targetId of instances.keys()) add({ roomId, channelId: 'main', targetId });
    }
    return { rooms };
  }
  const validRoute = row => row.access === route(row.from, row);
  function allowed(record, actor) {
    const row = rows.get(record.socialId);
    return row && row.targetId === record.input.targetAiclawId && row.messageId === record.input.message.messageId &&
      row.deliveryId === record.input.deliveryId && (actor === row.from ? validRoute(row) : visible(row, row.targetId, actor));
  }
  function viewer(row, id, actor) {
    if (![row.from, row.targetId].includes(id) || !validRoute(row)) return;
    const { roomId, channelId } = row;
    if (peer(id, roomId) === actor) return row.access;
    const sender = groups.stamp(row.from, roomId, channelId, actor);
    const reader = groups.stamp(id, roomId, channelId, actor);
    if (sender && reader) return hash([sender, reader]);
  }
  const visible = (row, id, actor) => !!row.audience[id]?.[actor] &&
    row.audience[id][actor] === viewer(row, id, actor);
  const project = row => ({ messageId: row.messageId, senderId: row.from, text: row.text,
    ...(row.image && { images: [row.image.attachmentId] }) });
  // The post is shared. Its execution belongs only to the addressed instance.
  function targetRun(row, id) {
    if (row.targetId !== id) return;
    const record = deliveries.get(row.deliveryId);
    if (record?.runId && record.socialId === row.key && record.input.roomId === row.roomId &&
        record.input.channel.channelId === row.channelId && record.input.channel.generation === row.targetGeneration &&
        allowed(record, row.from)) return record;
  }
  function timeline(id, roomId, channelId, actor) {
    return messages().filter(r => r.roomId === roomId && r.channelId === channelId && visible(r, id, actor))
      .map(row => {
        const message = project(row);
        if (row.targetId && !deliveries.get(row.deliveryId)?.runId)
          return { ...message, executionState: 'not_started', hint: '已发到频道，AIClaw 未读取' };
        const record = targetRun(row, id);
        return record ? { ...message, ...groupState(record) } : message;
      });
  }
  async function download(req, res, url, reply) {
    const actor = users.get(req.headers.authorization);
    const id = url.searchParams.get('id');
    const row = messages().find(m => m.messageId === url.searchParams.get('messageId'));
    if (!actor || !row?.image || !imageHeader(req) || req.headersDistinct.authorization?.length !== 1 ||
        !['GET', 'HEAD'].includes(req.method) || !visible(row, id, actor)) return reply(404, 'ATTACHMENT_NOT_FOUND');
    const record = { input: { deliveryId: row.deliveryId, message: { body: { images: [row.image] } } } };
    return images.read(req, res, reply, record, url.searchParams.get('attachmentId'), () => visible(row, id, actor));
  }
  function history(id, { roomId, channelId }) {
    const result = [];
    const posts = messages().filter(r => r.roomId === roomId && r.channelId === channelId &&
      [r.from, r.targetId].includes(id) && validRoute(r));
    function appendReply(record) {
      if (record?.final?.pointer.replyMessageId) result.push({ messageId: record.final.pointer.replyMessageId,
        senderId: id, text: record.final.text ?? '', ...(record.event?.type === 'IMAGE' &&
          { images: [record.event.attachment.attachmentId] }) });
    }
    function appendPost(row) {
      result.push(project(row));
      appendReply(targetRun(row, id));
    }
    let position = 0, next = 0;
    for (const item of commands.values()) {
      while (next < posts.length && posts[next].position <= position) appendPost(posts[next++]);
      position++;
      if (item.key !== key(id, roomId, channelId) || !item.record ||
          !(item.status === 202 || item.body === 'RUN_BUSY')) continue;
      const record = deliveries.get(item.operationId);
      const { message } = record.input;
      if (record.contact ? groups.contact(id, message.senderId) !== record.contact :
        !groups.permitted(record, message.senderId)) continue;
      if (message.kind !== 'TEXT' && message.kind !== 'IMAGES') continue;
      result.push({ messageId: message.messageId, senderId: message.senderId, text: message.body.text,
        ...(message.body.images && { images: message.body.images.map(m => m.attachmentId) }) });
      appendReply(record);
    }
    for (; next < posts.length; next++) appendPost(posts[next]);
    const recent = [];
    let budget = 960000;
    for (const message of result.reverse()) {
      budget -= Buffer.byteLength(JSON.stringify(message)) + 1;
      if (budget < 0 || recent.length >= 50) break;
      recent.push(message);
    }
    return { messages: recent.reverse() };
  }

  function lineage(record) {
    let parent = record.input.message.messageId;
    let hop = 1;
    while (true) {
      const row = messages().find(m => m.messageId === parent);
      if (!row) break;
      if (++hop > 5) return;
      parent = row.source;
    }
    if (![...commands.values()].some(c => c.record?.input.message.messageId === parent &&
        c.record.input.message.senderType === 'HUMAN')) return;
    return { origin: parent, hop };
  }
  async function wake(row) {
    const { targetId: id, roomId, channelId, deliveryId: operationId } = row;
    const connection = sockets.get(id);
    if (!current(connection) || connection.token.social !== socialProtocol) return;
    const common = { protocol: 'aiclaw.mock.channels.v1', connectionEpoch: connection.epoch, aiclawId: id,
      operationId, roomId };
    const reply = await request(connection, { ...common, action: 'read', channel: { channelId, generation: '1', revision: '1' } });
    if (!reply?.state?.resources || !current(connection) || !validRoute(row)) return;
    const { generation, revision } = reply.state;
    if (generation !== row.targetGeneration) return;
    const channel = { channelId, generation, revision };
    const record = trigger({ id, roomId, channel, user: row.from, text: row.text, deliveryId: operationId,
      configVersion: instances.get(id).configVersion });
    record.socialId = row.key;
    record.audience = row.audience[id];
    Object.assign(record.input.message, { senderType: 'AICLAW', messageId: row.messageId, mentions: [id],
      ...(row.image && { kind: 'IMAGES', body: { protocol: imageProtocol, text: '', images: [row.image] } }) });
    await request(connection, { ...common, action: 'message', channel, trigger: record.input });
  }

  const attempts = [];
  async function handle(req, res, reply, record, authorized) {
    res.setHeader('Cache-Control', 'private, no-store');
    const { input, runId } = record;
    const { targetAiclawId: id, message } = input;
    const upload = req.method === 'PUT';
    if (upload ? !imageHeader(req) || req.headersDistinct['x-social-command']?.length !== 1 ||
        !/^[a-f0-9]{64}$/.test(req.headers['x-content-sha256']) :
      req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return reply(400, 'INVALID_PROTOCOL');
    const call = upload ? JSON.parse(Buffer.from(req.headers['x-social-command'], 'base64url')) :
      await json(req, undefined, { strictUtf8: true });
    if (!validCommand(call, upload)) return reply(400, 'INVALID_ARGUMENT');
    const { action, requestId, target } = call;
    attempts.push({ action, requestId, runId });
    await faults.beforeSocial?.(call);
    const respond = result => {
      if (result.messageId && faults.dropSocial > 0) { faults.dropSocial--; return res.destroy(); }
      return reply(200, result);
    };
    if (!authorized() || !bot(id)) return reply(404, 'RUN_NOT_FOUND');
    if (action === 'listRooms') return respond(listRooms(id, runId));
    if (!target) return respond(friends(id, call, runId));
    const { roomId, channelId, targetId } = target;
    const access = route(id, target);
    const valid = () => access && route(id, target) === access && target.grant === grant(id, runId, target, access);
    if (!valid() || (action === 'readMessages' && targetId)) return respond(forbidden);
    if (action === 'readMessages') return respond(history(id, target));
    if (!targetId && roomId === input.roomId && channelId === input.channel.channelId)
      return respond({ error: 'REPLY_IN_CURRENT_RUN' });
    const digest = hash([runId, call, upload && req.headers['content-type'], upload && req.headers['x-content-sha256']]);
    const receipt = receiptKey(id, requestId);
    const prior = () => rows.get(receipt)?.digest === digest ? rows.get(receipt).result : conflict;
    if (rows.has(receipt)) return respond(prior());
    const chain = lineage(record);
    if (!chain) return respond(forbidden);
    const deliveryId = randomUUID();
    let image;
    if (upload) {
      const stage = await images.stage(req, res, (status, value) => ({ status, value }),
        () => authorized() && valid() && !rows.has(receipt) && digest);
      if (!authorized() || !valid()) return respond(forbidden);
      if (rows.has(receipt)) return respond(prior());
      if (stage.status !== 201) return reply(stage.status, stage.value);
      if (stage.value.sha256 !== req.headers['x-content-sha256']) return reply(422, 'INVALID_IMAGE');
      [image] = images.bind([stage.value.attachmentId], digest, deliveryId) ?? [];
      if (!image) return respond(forbidden);
    }
    const messageId = 'message-' + deliveryId;
    const row = { key: receipt, digest, deliveryId, messageId, position: commands.size, source: message.messageId, ...chain, from: id,
      targetGeneration: targetId && generation(targetId, roomId, channelId),
      roomId, channelId, targetId, access, text: call.text ?? '', image, audience: {}, result: { messageId } };
    for (const recipient of targetId ? [id, targetId] : [id])
      row.audience[recipient] = Object.fromEntries(Object.keys(auth.users).map(user => [user, viewer(row, recipient, user)]));
    save(row);
    if (targetId && row.hop <= 4) await wake(row);
    return respond(row.result);
  }
  return { handle, human, peer, allowed, timeline, download, attempts, messages };
}
