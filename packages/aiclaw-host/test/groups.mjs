import { createHash, randomUUID } from 'node:crypto';
import { exact } from './history-rpc.mjs';

export const groupProtocol = 'aiclaw.mock.groups.v1';
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const shapes = new Map([
  ['switch', ['enabled']], ['preset', ['id', 'rooms']], ['invite', ['id', 'roomId']],
  ['remove', ['id', 'roomId']], ['leave', ['roomId']], ['inviteUser', ['roomId', 'user']],
  ['join', ['roomId']], ['kick', ['roomId', 'user']], ['block', ['id', 'blocked']],
  ['blockUser', ['id', 'user', 'blocked']], ['addMember', ['id', 'roomId', 'channelId', 'user']],
  ['removeMember', ['id', 'roomId', 'channelId', 'user']],
  ['joinChannel', ['id', 'roomId', 'channelId']], ['removeTarget', ['id', 'roomId', 'channelId']],
]);
export function validGroupCommand(input) {
  const fields = shapes.get(input?.action);
  return !!fields && alias(input.commandId) && exact(input, ['action', 'commandId', ...fields]) &&
    fields.every(field => {
      const value = input[field];
      if (field === 'rooms') return Array.isArray(value) && value.length <= 64 &&
        value.every(alias) && new Set(value).size === value.length;
      if (field === 'enabled' || field === 'blocked') return typeof value === 'boolean';
      return alias(value) && !(field === 'channelId' && value === 'main');
    });
}

export function mentionsTarget(list, id) {
  return Array.isArray(list) && list.length > 0 && list.length <= 64 && list.every(m => m === id);
}

export function groupHeader(req) {
  return req.headersDistinct['x-aiclaw-groups']?.length === 1 && req.headers['x-aiclaw-groups'] === groupProtocol;
}

// One SQLite snapshot orders social changes and command receipts even with the Host offline.
// Membership IDs are never recycled. Regranting a permission cannot undo a revocation.
export function groupApi({ db, auth, owner, users, instances, faults, json, changed }) {
  if (!auth.server || !owner || auth.server === owner || [owner, auth.server].some(t => users.has('Bearer ' + t)))
    throw Error('Distinct group identities required');
  db.exec('CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY, data TEXT)');
  const saved = db.prepare('SELECT data FROM groups WHERE id = 1').get();
  const state = saved ? JSON.parse(saved.data) :
    { enabled: false, gate: randomUUID(), rooms: [], links: [], blocks: [], receipts: [] };
  const persist = () => db.prepare('INSERT OR REPLACE INTO groups VALUES (1, ?)').run(JSON.stringify(state));
  const room = roomId => state.rooms.find(r => r.roomId === roomId);
  const link = (id, roomId) => state.links.find(r => r.roomId === roomId && r.id === id);
  const human = (group, user) => group.members.find(m => m.user === user);
  const member = user => ({ user, epoch: randomUUID() });
  if (!saved) {
    for (const r of auth.rooms.filter(r => r.kind === 'group')) {
      if (!room(r.roomId)) state.rooms.push({ roomId: r.roomId, admin: r.admin,
        members: r.members.map(member), invites: [] });
      state.links.push({ id: r.id, roomId: r.roomId, target: r.admitted ? randomUUID() : null, channels: [] });
    }
    persist();
  }
  const block = (id, user) => state.blocks.find(b => b.id === id && b.user === user);
  const blocked = (id, user) => block(id, user)?.human || block(id, user)?.bot;
  function active(id, roomId) {
    const entry = link(id, roomId);
    return state.enabled && instances.get(id)?.active && entry?.allowed && entry.target;
  }
  function contact(id, peer) {
    if (blocked(id, peer) || blocked(peer, id)) return;
    return hash([id, peer, block(id, peer)?.epoch, block(peer, id)?.epoch]);
  }
  function seat(id, roomId, channelId) {
    if (!active(id, roomId)) return;
    const entry = link(id, roomId);
    const channel = entry.channels.find(c => c.channelId === channelId);
    if (channelId !== 'main' && channel?.parent !== entry.target) return;
    return hash([id, roomId, channelId, state.gate, entry.allowed, entry.target, channel?.epoch]);
  }
  function stamp(id, roomId, channelId, user) {
    if (!active(id, roomId) || blocked(id, user)) return;
    const entry = link(id, roomId);
    const person = human(room(roomId), user);
    if (!person) return;
    const channel = entry.channels.find(c => c.channelId === channelId);
    const seat = channel?.members.find(m => m.user === user && m.parent === person.epoch);
    if (channelId !== 'main' && (!seat || channel?.parent !== entry.target)) return;
    return hash([id, roomId, channelId, user, state.gate, entry.allowed, entry.target, person.epoch,
      block(id, user)?.epoch, channel?.epoch, seat?.epoch]);
  }
  function participants(id, roomId, channelId) {
    return room(roomId)?.members.map(m => m.user).filter(user => stamp(id, roomId, channelId, user)) ?? [];
  }
  function create(id, roomId, channelId, actor, members) {
    const entry = link(id, roomId);
    const group = room(roomId);
    entry.channels.push({ channelId, creator: human(group, actor).epoch, parent: entry.target, epoch: randomUUID(),
      members: members.map(user => ({ ...member(user), parent: human(group, user).epoch })) });
    persist();
  }
  function audience(id, roomId, channelId) {
    return Object.fromEntries(participants(id, roomId, channelId).map(user => [user, stamp(id, roomId, channelId, user)]));
  }
  function permitted(record, user) {
    const { targetAiclawId: id, roomId, channel } = record.input;
    const current = stamp(id, roomId, channel.channelId, user);
    return !!current && record.audience?.[user] === current;
  }
  async function handle(req, res, reply) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!groupHeader(req) || req.method !== 'POST' || req.headers['content-type'] !== 'application/json')
      return reply(400, 'INVALID_PROTOCOL');
    if (req.headersDistinct.authorization?.length !== 1) return reply(401, 'UNAUTHORIZED');
    const input = await json(req, 16384);
    if (!validGroupCommand(input)) return reply(400, 'INVALID_ARGUMENT');
    const { action, commandId, id, roomId, channelId, user } = input;
    const token = req.headers.authorization;
    const actor = users.get(token);
    const server = token === 'Bearer ' + auth.server;
    const manager = token === 'Bearer ' + owner && !faults.ownerRevoked;
    const denied = () => reply(403, 'GROUP_FORBIDDEN');
    if (action === 'switch' || action === 'blockUser') {
      if (!server) return denied();
    } else if (action === 'preset') {
      if (!manager) return denied();
    } else if (!actor) return denied();
    if (id && !instances.get(id)?.managed) return denied();
    if (user && !Object.hasOwn(auth.users, user) &&
        !(auth.social && action === 'blockUser' && instances.get(user)?.managed)) return denied();
    const key = JSON.stringify([actor, server, manager, commandId]);
    const prior = state.receipts.find(c => c.key === key);
    const digest = hash(input);
    const ok = () => reply(200, { commandId });
    if (prior) return prior.digest === digest ? ok() : reply(409, 'REQUEST_CONFLICT');
    const group = room(roomId);
    const entry = link(id, roomId);
    const admin = group?.admin === actor && actor && human(group, actor);
    if (action === 'switch') {
      if (state.enabled !== input.enabled) state.gate = randomUUID();
      state.enabled = input.enabled;
    } else if (action === 'preset') {
      if (!input.rooms.every(r => link(id, r))) return denied();
      for (const item of state.links.filter(r => r.id === id))
        item.allowed = input.rooms.includes(item.roomId) ? item.allowed ?? randomUUID() : null;
    } else if (action === 'blockUser' || action === 'block') {
      const who = user ?? actor;
      const row = block(id, who) ?? { id, user: who };
      const field = server ? 'bot' : 'human';
      if (!!row[field] !== input.blocked) {
        if (!row.epoch) state.blocks.push(row);
        row.epoch = randomUUID();
        row[field] = input.blocked;
      }
    } else if (!group) return denied();
    else if (action === 'invite') {
      if (!admin || !state.enabled || !entry?.allowed || !instances.get(id).active || blocked(id, actor)) return denied();
      entry.target ??= randomUUID();
    } else if (action === 'remove') {
      if (!admin || !entry?.target) return denied();
      entry.target = null;
    } else if (action === 'leave' || action === 'kick') {
      const who = user ?? actor;
      if ((user && !admin) || group.admin === who || !human(group, who)) return denied();
      group.members = group.members.filter(m => m.user !== who);
    } else if (action === 'inviteUser') {
      if (!admin || human(group, user)) return denied();
      if (!group.invites.includes(user)) group.invites.push(user);
    } else if (action === 'join') {
      if (!group.invites.includes(actor) || human(group, actor)) return denied();
      group.invites = group.invites.filter(u => u !== actor);
      group.members.push(member(actor));
    } else {
      const channel = entry?.channels.find(c => c.channelId === channelId);
      if (!channel || !active(id, roomId) || channel.creator !== human(group, actor)?.epoch ||
          blocked(id, actor)) return denied();
      if (action === 'joinChannel') {
        if (channel.parent !== entry.target) channel.epoch = randomUUID();
        channel.parent = entry.target;
      } else if (action === 'removeTarget') channel.parent = null;
      else {
        if (actor === user || !stamp(id, roomId, channelId, actor)) return denied();
        const person = human(group, user);
        if (!person || (action === 'addMember' && blocked(id, user))) return denied();
        if (action === 'addMember' && stamp(id, roomId, channelId, user)) return denied();
        channel.members = channel.members.filter(m => m.user !== user);
        if (action === 'addMember') channel.members.push({ ...member(user), parent: person.epoch });
      }
    }
    state.receipts.push({ key, digest });
    persist();
    changed();
    return ok();
  }
  return { handle, link, contact, seat, participants, stamp, create, audience, permitted };
}
