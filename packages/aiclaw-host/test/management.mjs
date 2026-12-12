import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { exact, historyRpc } from './history-rpc.mjs';

export const managementProtocol = 'aiclaw.mock.management.v1';
const prefix = '/api/v2/mock/management/';
const fields = ['runtime', 'model', 'directory'];
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const list = values => Array.isArray(values) && values.length && values.every(alias) &&
  new Set(values).size === values.length;
export function validPolicy(policy, inventory) {
  return exact(policy, ['allowed', 'defaults']) && exact(policy.allowed, fields) && exact(policy.defaults, fields) &&
    fields.every(key => list(policy.allowed[key]) && policy.allowed[key].every(id => inventory[key].includes(id)) &&
      policy.allowed[key].includes(policy.defaults[key]));
}
export function validResources(value, policy) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, id]) => fields.includes(key) && policy.allowed[key].includes(id));
}

export function managementApi({ auth, root, instances, sockets, runs, faults, now, send, json, trigger }) {
  const { hostId, hostKey, pairCode, owner, user } = auth;
  if (![hostKey, pairCode, owner, user].every(value => typeof value === 'string' && value) ||
      new Set([hostKey, pairCode, owner, user]).size !== 4 || !alias(hostId)) throw Error('Invalid test identities');
  const db = new DatabaseSync(join(root, 'management.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS management (id INTEGER PRIMARY KEY, snapshot TEXT)');
  const saved = db.prepare('SELECT snapshot FROM management WHERE id = 1').get();
  let state = saved ? JSON.parse(saved.snapshot) : { hostId, bound: false, entries: [], commands: [] };
  if (state.hostId !== hostId) throw Error('Wrong host');
  for (const entry of state.entries) instances.set(entry.id, entry);
  let inventory = new Map();
  let lastSeen = -Infinity;
  const online = () => now() - lastSeen < 3000;
  const current = connection => {
    if (!connection || connection.ws.readyState !== 1 || sockets.get(connection.id) !== connection) return false;
    const entry = instances.get(connection.id);
    return entry?.active && entry.managed && connection.token.management === managementProtocol &&
      connection.token.expiry > now() && connection.token.revision === entry.revision;
  };
  const history = historyRpc({ protocol: managementProtocol, sockets, runs, current, faults, send });
  function sync(input, reply) {
    if (!exact(input, ['hostId', 'inventory']) || input.hostId !== hostId || !Array.isArray(input.inventory) ||
        !input.inventory.every(slot => exact(slot, ['id', 'resources']) && alias(slot.id) &&
          exact(slot.resources, fields) && fields.every(key => list(slot.resources[key]))) ||
        new Set(input.inventory.map(slot => slot.id)).size !== input.inventory.length) return reply(400, 'INVALID_INVENTORY');
    inventory = new Map(input.inventory.map(slot => [slot.id, slot.resources]));
    lastSeen = now();
    const assignments = state.entries.filter(entry => entry.active && inventory.has(entry.id) &&
      validPolicy(entry.policy, inventory.get(entry.id))).map(({ id, secret, revision, policy }) =>
      ({ id, secret, revision, policy }));
    return reply(200, { protocol: faults.managementProtocol ?? managementProtocol, hostId, assignments });
  }

  function command(input, reply) {
    const { commandId, action, id } = input;
    const invalid = () => reply(400, 'INVALID_COMMAND');
    if (!alias(commandId)) return invalid();
    const previous = state.commands.find(row => row.commandId === commandId);
    if (previous) return previous.digest === digest(input) ? reply(200, previous.result) : reply(409, 'COMMAND_CONFLICT');
    const next = structuredClone(state);
    const keys = (...extra) => exact(input, ['commandId', 'action', 'id', ...extra]);
    const name = () => typeof input.name === 'string' && input.name.trim() && input.name.length <= 64;
    const before = instances.get(id);
    let entry = next.entries.find(row => row.id === id);
    if (action === 'bind') {
      if (!keys('pairCode') || id !== hostId || input.pairCode !== pairCode || next.bound || !online())
        return reply(403, 'PAIRING_DENIED');
      next.bound = true;
    } else {
      if (!next.bound || !alias(id)) return invalid();
      if (action === 'create') {
        if (before) return reply(409, 'ALREADY_EXISTS');
        if (!keys('name', 'policy') || !name() || !online() || !inventory.has(id) ||
            !validPolicy(input.policy, inventory.get(id))) return invalid();
        entry = { id, name: input.name, policy: input.policy, managed: true, active: true,
          revision: 1, secret: randomUUID(), configVersion: '1' };
        next.entries.push(entry);
      } else {
        if (!entry) return reply(404, 'INSTANCE_NOT_FOUND');
        if (action === 'rename' && keys('name') && name()) entry.name = input.name;
        else if (action === 'persona' && keys('persona') && typeof input.persona === 'string' &&
            input.persona.length <= 65536) entry.persona = input.persona;
        else {
          if (action === 'configure' && keys('policy') && online() && inventory.has(id) &&
              validPolicy(input.policy, inventory.get(id))) entry.policy = input.policy;
          else if (action === 'stop' && keys()) entry.active = false;
          else if (action === 'start' && keys()) entry.active = true;
          else if (action !== 'rotate' || !keys()) return invalid();
          if ([...runs.values()].some(run => run.input.targetAiclawId === id && !run.final && !run.stopped))
            return reply(409, 'INSTANCE_BUSY');
          entry.revision++;
          entry.secret = randomUUID();
        }
        entry.configVersion = String(BigInt(entry.configVersion) + 1n);
      }
    }
    const result = { commandId, id, ...(entry && { revision: entry.revision, configVersion: entry.configVersion }) };
    next.commands.push({ commandId, digest: digest(input), result });
    db.prepare('INSERT OR REPLACE INTO management VALUES (1, ?)').run(JSON.stringify(next));
    state = next;
    if (entry) {
      instances.set(id, entry);
      const connection = sockets.get(id);
      if (connection?.ws.readyState === 1) {
        if (before.revision !== entry.revision) {
          send(connection, 'ws.reconnect', { reason: 'SESSION_REVOKED', retryAfterMs: 0 });
          connection.ws.close();
        } else send(connection, 'aiclaw.config.updated', { aiclawId: id, configVersion: entry.configVersion });
      }
    }
    return reply(200, result);
  }

  async function handle(req, res, url, reply) {
    res.setHeader('Cache-Control', 'private, no-store');
    const headers = req.headersDistinct;
    if (headers.authorization?.length !== 1) return reply(401, 'UNAUTHORIZED');
    if (headers['x-aiclaw-management']?.length !== 1 || headers['x-aiclaw-management'][0] !== managementProtocol)
      return reply(400, 'INVALID_PROTOCOL');
    const is = token => req.headers.authorization === 'Bearer ' + token;
    const post = req.method === 'POST' && req.headers['content-type'] === 'application/json';
    const path = url.pathname;
    if (post && path === prefix + 'sync' && is(hostKey)) return sync(await json(req, 131072), reply);
    if (post && path === prefix + 'commands' && is(owner) && !faults.ownerRevoked) return command(await json(req, 262144), reply);
    if (req.method === 'GET' && path === prefix + 'status' && is(owner) && !faults.ownerRevoked)
      return reply(200, { hostId, bound: state.bound, online: state.bound && online(),
        inventory: state.bound ? Object.fromEntries(inventory) : {},
        instances: state.entries.map(({ id, active, name, configVersion, revision, policy }) =>
          ({ id, active, name, configVersion, revision, policy, online: current(sockets.get(id)) })) });
    const query = /^\/api\/v2\/aiclaw\/([^/]+)\/history\/sessions(?:\/([^/]+)\/records)?$/.exec(path);
    if (query && req.method === 'GET') {
      const allowed = () => is(owner) && state.bound && instances.get(query[1])?.managed && !faults.ownerRevoked;
      if (!allowed()) return reply(404, 'USER_NOT_FOUND');
      return history.handle(query[1], query[2], url.searchParams, allowed, reply);
    }
    const match = /^\/api\/v2\/mock\/management\/instances\/([^/]+)\/(resources|messages)$/.exec(path);
    if (match && is(user)) {
      const id = match[1];
      const input = post ? await json(req, 262144) : undefined;
      const entry = instances.get(id);
      if (!entry?.managed || !entry.active) return reply(404, 'INSTANCE_NOT_FOUND');
      if (match[2] === 'resources' && req.method === 'GET') return reply(200, entry.policy);
      if (match[2] === 'messages' && post) {
        if (sockets.get(id)?.token.channels) return reply(409, 'CHANNEL_REQUIRED');
        if (!exact(input, ['roomId', 'text', 'resources']) || !alias(input.roomId) ||
            typeof input.text !== 'string' || !validResources(input.resources, entry.policy))
          return reply(400, 'INVALID_SELECTION');
        if (!current(sockets.get(id))) return reply(503, 'AICLAW_OFFLINE');
        const deliveryId = randomUUID();
        trigger({ id, deliveryId, configVersion: entry.configVersion, ...input });
        return reply(202, { deliveryId });
      }
    }
    return reply(403, 'FORBIDDEN');
  }
  return { handle, current, receive: history.receive, close: () => db.close() };
}
