import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { groupApi, groupHeader, groupProtocol, mentionsTarget } from './groups.mjs';
import { imageHeader, imageProtocol, imageStore, validIds } from './images.mjs';
import { socialApi } from './social.mjs';
import { exact } from './history-rpc.mjs';

export const channelProtocol = 'aiclaw.mock.channels.v1';
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);
const version = value => typeof value === 'string' && /^[1-9]\d{0,63}$/.test(value);
const members = list => Array.isArray(list) && list.length > 0 && list.length <= 64 &&
  list.every(alias) && new Set(list).size === list.length;
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const choice = value => exact(value, ['runtime', 'model', 'directory']) && Object.values(value).every(alias);
const scope = ['roomId', 'channelId', 'action'];

export function validCommand(input, images = false) {
  if (!alias(input?.roomId) || !alias(input.channelId)) return false;
  if (input.action === 'read') return exact(input, scope);
  if (!alias(input.commandId)) return false;
  if (input.action === 'create') return exact(input, [...scope, 'commandId', 'members']) &&
    input.channelId !== 'main' && members(input.members);
  const keys = [...scope, 'commandId', 'generation', 'revision'];
  if (!version(input.generation) || !version(input.revision)) return false;
  if (input.action === 'configure') return exact(input, [...keys, 'resources']) && choice(input.resources);
  if (input.action === 'reset') return exact(input, keys);
  return input.action === 'message' && (exact(input, [...keys, 'text']) ||
    (images && validIds(input.images) && exact(input, [...keys, 'text', 'images']))) && typeof input.text === 'string' &&
    input.text.isWellFormed() && Buffer.byteLength(input.text) <= 262144;
}

export function validResult(result, action, operationId, channelId) {
  if (exact(result, ['error'])) return ['STALE_CHANNEL', 'RUN_BUSY', 'SESSION_LOCKED', 'INVALID_SELECTION',
    'CONFIGURATION_REQUIRED', 'REQUEST_CONFLICT', 'INVALID_ARGUMENT', 'UNKNOWN_REQUEST'].includes(result.error);
  if (action === 'message') return result?.deliveryId === operationId && uuid(operationId) && uuid(result.sessionRef) &&
    (exact(result, ['deliveryId', 'sessionRef']) ||
      (exact(result, ['deliveryId', 'sessionRef', 'warning']) && result.warning === 'SHARED_DIRECTORY'));
  if (!exact(result, ['state'])) return false;
  const s = result.state;
  const keys = ['channelId', 'generation', 'revision', 'locked'];
  if (s?.channelId !== channelId || !version(s.generation) || !version(s.revision) || typeof s.locked !== 'boolean')
    return false;
  return exact(s, keys) ? !s.locked && action !== 'configure' :
    action !== 'reset' && exact(s, [...keys, 'resources', 'sessionRef']) && choice(s.resources) && uuid(s.sessionRef);
}

// Membership and message durability belong to the mock. Host alone serializes
// configuration, admission and reset. A retry can only look up its original decision.
export function channelApi({ auth, owner, root, instances, sockets, deliveries, current, json, send, trigger, faults, validResources, store, previews, now, counters, attachmentReads }) {
  const users = new Map(Object.entries(auth.users).map(([id, token]) => ['Bearer ' + token, id]));
  if (users.size !== Object.keys(auth.users).length || ![...users.values()].every(alias)) throw Error('Invalid users');
  const db = new DatabaseSync(join(root, 'channels.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const put = db.prepare('INSERT INTO commands VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
  const commands = new Map(db.prepare('SELECT * FROM commands ORDER BY rowid').all().map(row => [row.id, JSON.parse(row.data)]));
  const channels = new Map();
  const pending = new Map();
  const key = (id, room, channel) => JSON.stringify([id, room, channel]);
  for (const row of commands.values()) {
    if (row.members) channels.set(row.key, row.members);
    if (row.record && !deliveries.has(row.operationId)) deliveries.set(row.operationId, row.record);
  }
  const images = auth.images && imageStore({ db, root, now, faults, counters, attachmentReads });
  const groups = auth.server && groupApi({ db, auth, owner, users, instances, faults, json, changed });
  const social = auth.social && groups && images && socialApi({ db, auth, groups, images, users, instances,
    sockets, current, request, trigger, deliveries, commands, channels, key, json, faults, groupState });
  function groupState(record, initiator = false) {
    const final = record.final?.pointer.replyMessageId && previews.read(record).final;
    if (final && !initiator) delete final.runId;
    return { state: record.final || record.stopped ? 'DONE' : 'BUSY', ...(final && { final }) };
  }
  function roomFor(id, roomId) {
    const room = auth.rooms.find(r => r.id === id && r.roomId === roomId);
    if (social) {
      const peer = social.peer(id, roomId);
      if (peer) return { kind: 'private', members: [peer] };
    } else if (room?.kind === 'private' && room.members.length === 1) return room;
    if (groups?.link(id, roomId)) return { kind: 'group', members: groups.participants(id, roomId, 'main') };
  }
  function participants(id, roomId, channelId) {
    const room = roomFor(id, roomId);
    if (!room) return [];
    if (room.kind === 'group') return groups.participants(id, roomId, channelId);
    return channelId === 'main' ? room.members :
      (channels.get(key(id, roomId, channelId)) ?? []).filter(user => room.members.includes(user));
  }
  function member(record, user) {
    const { targetAiclawId, roomId, channel } = record.input;
    if (!instances.get(targetAiclawId)?.active) return false;
    if (record.socialId) return !!social?.allowed(record, user);
    if (record.contact) return !!social && record.contact === groups.contact(targetAiclawId, user) &&
      social.peer(targetAiclawId, roomId) === user;
    if (groups?.link(targetAiclawId, roomId))
      return groups.permitted(record, user);
    return channel && participants(targetAiclawId, roomId, channel.channelId).includes(user);
  }
  function reader(id, roomId, channelId, token) {
    const actor = users.get('Bearer ' + token);
    if (!participants(id, roomId, channelId).includes(actor)) throw Error('Not a channel member');
    const issued = groups?.stamp(id, roomId, channelId, actor);
    return store.reader(roomId, 1, { id, channelId, actor, allowed: record =>
      issued === groups?.stamp(id, roomId, channelId, actor) && member(record, actor) });
  }
  function revoked(id) {
    return [...deliveries.values()].filter(r => r.input.targetAiclawId === id && r.audience && !r.final && !r.stopped &&
      !member(r, r.input.triggerUserId)).map(r => r.input.deliveryId);
  }
  function changed() {
    for (const [id, connection] of sockets) {
      if (!current(connection) || !connection.token.groups) continue;
      const list = revoked(id);
      if (list.length) send(connection, 'mock.groups.revoked', { protocol: groupProtocol, aiclawId: id,
        connectionEpoch: connection.epoch, deliveries: list });
    }
  }
  function request(connection, payload) {
    const requestId = randomUUID();
    return new Promise(resolve => {
      function finish(value) {
        clearTimeout(timer);
        pending.delete(requestId);
        connection.ws.off('close', close);
        resolve(value);
      }
      const close = () => finish();
      const timer = setTimeout(close, 3000);
      connection.ws.once('close', close);
      pending.set(requestId, { connection, finish, payload });
      send(connection, 'mock.channel.request', faults.channelRequest?.(structuredClone(payload)) ?? payload, requestId);
    });
  }
  function receive(connection, frame) {
    const call = pending.get(frame.requestId);
    if (!call || call.connection !== connection) return false;
    const { payload, finish } = call;
    const response = frame.payload;
    const fields = ['protocol', 'connectionEpoch', 'aiclawId', 'operationId'];
    if (frame.type !== 'mock.channel.response' || !exact(response, [...fields, 'result']) ||
        !fields.every(k => response[k] === payload[k])) finish();
    else {
      const record = deliveries.get(payload.operationId);
      if (record && validResult(response.result, 'message', payload.operationId, payload.channel.channelId) &&
          !response.result.error) record.sessionRef = response.result.sessionRef;
      if (payload.action === 'reset' && response.result?.state) {
        for (const old of deliveries.values()) {
          const { targetAiclawId, roomId, channel } = old.input;
          if (targetAiclawId === payload.aiclawId && roomId === payload.roomId &&
              channel?.channelId === payload.channel.channelId && channel.generation === payload.channel.generation)
            previews.release(old, true);
        }
      }
      if (faults.dropChannelResponse > 0) { faults.dropChannelResponse--; finish(); }
      else finish(response.result);
    }
    return true;
  }

  function mediaScope(id, room, channel, actor) {
    if (!instances.get(id)?.active || !participants(id, room, channel).includes(actor)) return;
    return JSON.stringify([id, room, channel, actor, groups.stamp(id, room, channel, actor) ?? (social && groups.contact(id, actor))]);
  }
  async function stage(req, res, id, room, channel, reply) {
    const actor = req.headersDistinct.authorization?.length === 1 && users.get(req.headers.authorization);
    if (!actor) return reply(401, 'UNAUTHORIZED');
    if (!images || !groups || !groupHeader(req) || req.headers['x-aiclaw-channels'] !== channelProtocol ||
        sockets.get(id)?.token.images !== imageProtocol) return reply(400, 'INVALID_PROTOCOL');
    return images.stage(req, res, reply, () => mediaScope(id, room, channel, actor));
  }
  async function handle(req, res, id, reply) {
    res.setHeader('Cache-Control', 'private, no-store');
    const actor = req.headersDistinct.authorization?.length === 1 && users.get(req.headers.authorization);
    if (!actor) return reply(401, 'UNAUTHORIZED');
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json' ||
        req.headersDistinct['x-aiclaw-channels']?.length !== 1 || req.headers['x-aiclaw-channels'] !== channelProtocol)
      return reply(400, 'INVALID_PROTOCOL');
    const input = await json(req, undefined, { strictUtf8: true });
    const grouped = !!groups?.link(id, input?.roomId);
    if (grouped && !groupHeader(req)) return reply(400, 'INVALID_PROTOCOL');
    const mentions = grouped && input.action === 'message' ? input.mentions : undefined;
    if (mentions !== undefined) delete input.mentions;
    if (input?.action === 'message' && (input.kind === 'VOICE' || input.kind === 'AUDIO' ||
        Object.hasOwn(input, 'voice') || Object.hasOwn(input, 'transcript'))) return reply(400, 'VOICE_UNSUPPORTED');
    if (!validCommand(input, !!images && imageHeader(req))) return reply(400, 'INVALID_ARGUMENT');
    const { roomId, channelId, commandId, action, generation = '1', revision = '1' } = input;
    const entry = instances.get(id);
    const room = roomFor(id, roomId);
    const group = key(id, roomId, channelId);
    const access = () => groups.stamp(id, roomId, action === 'create' ? 'main' : channelId, actor);
    const original = grouped ? access() : social && groups.contact(id, actor);
    const permitted = () => (grouped ? original && access() === original : !social || original === groups.contact(id, actor)) &&
      roomFor(id, roomId)?.members.includes(actor) &&
      (action === 'create' || participants(id, roomId, channelId).includes(actor));
    if (!entry?.active || !entry.managed || !permitted()) return reply(404, 'CHANNEL_NOT_FOUND');
    if (grouped && action === 'message') {
      if (!mentionsTarget(mentions, id))
        return reply(400, 'MENTION_REQUIRED');
      input.mentions = mentions;
    }
    const command = JSON.stringify([id, actor, commandId]);
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const previous = commands.get(command);
    if (previous && (grouped || social) && previous.access !== original) return reply(409, 'STALE_MEMBERSHIP');
    if (previous && previous.digest !== digest) return reply(409, 'REQUEST_CONFLICT');
    const row = previous ?? { key: group, digest, access: original, operationId: randomUUID() };
    const save = () => {
      put.run(command, JSON.stringify(row));
      commands.set(command, row);
    };
    const respond = () => reply(row.status, row.body);
    if (row.status) return respond();
    if (action === 'create') {
      if (channels.has(group)) return reply(409, 'CHANNEL_EXISTS');
      if (!input.members.includes(actor) || !input.members.every(user => room.members.includes(user)))
        return reply(403, 'INVALID_MEMBERS');
      if (grouped) groups.create(id, roomId, channelId, actor, input.members);
      row.members = input.members;
      row.status = 201;
      row.body = { channelId, members: row.members };
      save();
      channels.set(group, row.members);
      return respond();
    }
    if (action === 'configure' && !validResources(input.resources, entry.policy)) return reply(400, 'INVALID_SELECTION');
    const connection = sockets.get(id);
    if (!current(connection) || connection.token.channels !== channelProtocol) return reply(503, 'CHANNELS_OFFLINE');
    if (pending.size >= 64) return reply(429, 'BUSY');
    if (grouped && connection.token.groups !== groupProtocol) return reply(503, 'CHANNELS_OFFLINE');
    const { operationId } = row;
    const channel = { channelId, generation, revision };
    if (action === 'message' && !previous) {
      if (input.images && connection.token.images !== imageProtocol) return reply(400, 'INVALID_PROTOCOL');
      const attachments = input.images && images.bind(input.images, mediaScope(id, roomId, channelId, actor), operationId);
      if (input.images && !attachments) return reply(404, 'ATTACHMENT_NOT_FOUND');
      row.record = trigger({ id, roomId, channel, user: actor, text: input.text, deliveryId: operationId,
        configVersion: entry.configVersion });
      if (social && !grouped) {
        row.record.contact = original;
        row.record.audience = { [actor]: original };
      }
      if (attachments) {
        row.record.input.message.kind = 'IMAGES';
        row.record.input.message.body = { protocol: imageProtocol, text: input.text, images: attachments };
      }
      if (grouped) {
        row.record.input.message.mentions = [id];
        row.record.audience = groups.audience(id, roomId, channelId);
      }
    }
    if (!previous && action !== 'read') save();
    if (grouped && faults.beforeChannel) {
      await faults.beforeChannel();
      if (!permitted()) return reply(404, 'CHANNEL_NOT_FOUND');
    }
    const result = await request(connection, { protocol: channelProtocol, connectionEpoch: connection.epoch,
      aiclawId: id, operationId, roomId, action: previous ? 'lookup' : action, channel,
      ...(!previous && action === 'configure' && { resources: input.resources }),
      ...(!previous && row.record && { trigger: row.record.input }) });
    if (!permitted()) return reply(404, 'CHANNEL_NOT_FOUND');
    if (!current(connection)) return reply(503, 'CHANNELS_OFFLINE');
    if (!validResult(result, action, operationId, channelId)) return reply(502, 'CHANNEL_RESPONSE_MISSING');
    if (result.error === 'UNKNOWN_REQUEST') return reply(409, result.error);
    if (action === 'read') {
      const messages = [];
      for (const item of commands.values()) {
        if (item.key !== group || !item.record || !(item.status === 202 || item.body === 'RUN_BUSY')) continue;
        const record = deliveries.get(item.operationId);
        if ((grouped || social) && !member(record, actor)) continue;
        const { message, channel } = record.input;
        const invalid = grouped && !record.final && !member(record, message.senderId);
        messages.push({ messageId: message.messageId, generation: channel.generation, senderId: message.senderId,
          text: message.body.text,
          ...(record.final?.failureCode === 'IMAGES_UNSUPPORTED' && actor === message.senderId &&
            { failureCode: 'IMAGES_UNSUPPORTED', hint: '当前框架不支持图片，请更换框架后重试。' }),
          ...(!grouped && record.event?.type === 'IMAGE' && { image: record.event.attachment }), ...(item.body === 'RUN_BUSY' ? { unread: true, executed: false, reason: item.body } :
            grouped ? { ...groupState(record, actor === message.senderId),
              ...(actor === message.senderId && !invalid && { runId: record.runId }) } :
            { runId: record.runId, final: record.final?.pointer, warning: item.body.warning }) });
      }
      if (social) messages.push(...social.timeline(id, roomId, channelId, actor));
      return reply(200, { ...result, members: participants(id, roomId, channelId), messages });
    }
    row.status = result.error ? 409 : action === 'message' ? 202 : 200;
    row.body = result.error ?? result;
    save();
    return respond();
  }
  return { handle, stage, images, social, receive, member, reader, groups, revoked, close: () => db.close() };
}
