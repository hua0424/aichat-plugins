import { execFileSync } from 'node:child_process';
import { launcher } from './windows.js';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { readLocal, type Settings } from './config.js';
import { Host, parseJson } from './host.js';
import { opaque, sha } from './protocol.js';
import { alias, catalogIds, localAgent, managementProtocol, validPolicy, type Policy } from './resources.js';

export function startInstance(home: string, path: string, settings: Settings, selector?: string,
  settingsForRun?: () => Settings) {
  const identity = settings.aiclawV2;
  const root = join(home, 'v2', sha(JSON.stringify([identity.origin, identity.aiclawId])));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') execFileSync(launcher, ['--private', root], { windowsHide: true, timeout: 5000 });
  else chmodSync(root, 0o700);
  const lock = new DatabaseSync(join(root, 'host.lock'), { timeout: 0 });
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw Error('ALREADY_RUNNING');
      throw error;
    }
    const host = new Host(path, root, selector, identity, settingsForRun);
    return { stop: () => host.stop(), done: host.run().finally(() => lock.close()) };
  } catch (error) {
    lock.close();
    throw error;
  }
}

interface Assignment { id: string; secret: string; revision: number; policy: Policy }

export async function supervise(home: string, path: string, signal: AbortSignal) {
  const local = readLocal(path).mockHost;
  if (!local || !alias(local.hostId) || !opaque(local.hostKey) ||
      !/^http:\/\/(127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/.test(local.origin) ||
      new URL(local.origin).origin !== local.origin) throw Error('Loopback host required');
  const { origin, hostId, hostKey, catalogs, oarRuntimes, channels, groups, images, social, runCancel } = local;
  const inventory = Object.entries(catalogs).map(([id, catalog]) => {
    if (!alias(id)) throw Error('Invalid instance slot');
    return { id, resources: catalogIds(catalog) };
  });
  const running = new Map<string, ReturnType<typeof startInstance> & { revision: number }>();
  async function sync() {
    const response = await fetch(origin + '/api/v2/mock/management/sync', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      headers: { Authorization: 'Bearer ' + hostKey, 'Content-Type': 'application/json',
        'X-AIClaw-Management': managementProtocol },
      body: JSON.stringify({ hostId, inventory }),
    });
    if (!response.ok) { await response.body?.cancel(); throw Error('Host sync rejected'); }
    const snapshot: { protocol: string; hostId: string; assignments: Assignment[] } =
      await parseJson(response, 'management');
    if (snapshot.protocol !== managementProtocol || snapshot.hostId !== hostId || !Array.isArray(snapshot.assignments))
      throw Error('Invalid host assignment');
    const next = new Map<string, Assignment>();
    for (const item of snapshot.assignments) {
      if (!alias(item.id) || !Object.hasOwn(catalogs, item.id) || next.has(item.id) || !opaque(item.secret) ||
          !Number.isSafeInteger(item.revision) || item.revision < 1 || !validPolicy(item.policy, catalogs[item.id]))
        throw Error('Invalid instance assignment');
      next.set(item.id, item);
    }
    for (const [id, current] of running) {
      if (next.get(id)?.revision === current.revision) continue;
      current.stop();
      await current.done;
      running.delete(id);
    }
    for (const [id, { secret, policy, revision }] of next) {
      if (signal.aborted || running.has(id)) continue;
      const catalog = catalogs[id];
      const settings = (): Settings => {
        const { enabledAdapters, agentDefaults } = readLocal(path);
        return { enabledAdapters, agentDefaults, aiclawV2: { origin, aiclawId: id, instanceSecret: secret,
          oarRuntimes, mockImages: images === true && groups === true && channels === true,
          mockRunCancel: runCancel === true, mockMarkdownResult: true, mockQuestions: true, mockRunPreview: channels === true,
          managed: { policy, catalog, social: social === true, groups: channels === true && groups === true, channels: channels === true },
          agent: localAgent(catalog, policy.defaults) } };
      };
      try {
        const current = startInstance(home, path, settings(), id, settings);
        // A revoked or replaced identity stays down until the owner changes its revision.
        running.set(id, { ...current, revision, done: current.done.catch(() => {
          console.error('Managed instance disconnected');
        }) });
      } catch { console.error('Managed instance unavailable'); }
    }
  }
  try {
    while (!signal.aborted) {
      try { await sync(); }
      catch { await delay(800, undefined, { signal }).catch(() => {}); }
      await delay(200, undefined, { signal }).catch(() => {});
    }
  } finally {
    for (const current of running.values()) current.stop();
    await Promise.all([...running.values()].map(current => current.done));
  }
}
