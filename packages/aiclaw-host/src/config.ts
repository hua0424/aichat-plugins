import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Address, Config, Ready } from '@aiclaw/host-adapter-sdk';
import type { AdapterSource, PackagePin } from './execution.js';
import { managed } from './managed.js';
import { save } from './storage.js';
import type { Catalog, Choice, Policy } from './resources.js';

interface InstanceSettings {
  managed?: { catalog: Catalog; policy: Policy; social?: boolean; groups?: boolean; channels?: boolean };
  origin: string;
  aiclawId: string;
  instanceSecret: string;
  mockImages?: boolean;
  mockMarkdownResult?: boolean;
  mockRunPreview?: boolean;
  mockQuestions?: boolean;
  agent: Omit<Config, 'address' | 'persona'> & { frameworkId: string; adapterId?: string };
  oarRuntimes?: string[];
}
interface LocalSettings {
  mockHost?: { social?: boolean; images?: boolean; groups?: boolean; channels?: boolean; origin: string; hostId: string; hostKey: string; catalogs: Record<string, Catalog>; oarRuntimes?: string[] };
  enabledAdapters?: PackagePin[];
  agentDefaults?: Record<string, Address>;
  aiclawV2?: InstanceSettings;
  aiclawV2Instances?: Record<string, InstanceSettings>;
}
export type Settings = LocalSettings & { aiclawV2: InstanceSettings };
const id = /^[a-z][a-z0-9._-]{0,127}$/;

export function readLocal(path: string): LocalSettings {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
}

export function readConfig(path: string, selector?: string): Settings {
  const settings = readLocal(path);
  const instances = settings.aiclawV2Instances ?? {};
  const instance = selector === undefined ? settings.aiclawV2 :
    Object.hasOwn(instances, selector) ? instances[selector] : undefined;
  if (!instance || instance.managed || (selector !== undefined && instance.aiclawId !== selector)) throw Error('Unknown configured instance');
  return { ...settings, aiclawV2: instance };
}
export function sources(settings: Settings, from: string): AdapterSource[] {
  const builtin = { id: 'aiclaw.oar', package: '@botiverse/oar', version: '0.147.0' };
  const pins = settings.enabledAdapters ?? [];
  const extra = pins.flatMap(pin => {
    if (!pin || !id.test(pin.id) || pin.id === builtin.id || pins.filter(other => other?.id === pin.id).length > 1 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(pin.package) ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pin.version) ||
        (pin.export !== undefined && pin.export !== 'adapter')) return [];
    return [{ pin, from }];
  });
  return [{ pin: builtin, from, runtimes: settings.aiclawV2.oarRuntimes }, ...extra];
}
export async function candidate(settings: Settings, from: string, address: Address, persona?: string) {
  const { cwd, model, permission } = settings.aiclawV2.agent;
  const source = sources(settings, from).find(item => item.pin.id === address.adapterId);
  if (!source || !id.test(address.frameworkId) || permission !== 'full' ||
      typeof model !== 'string' || !model || !isAbsolute(cwd)) throw Error('Invalid local agent configuration');
  const canonical = realpathSync(cwd);
  if (!statSync(canonical).isDirectory()) throw Error('Invalid working directory');
  const config: Config = { address, cwd: canonical, model, permission, ...(persona ? { persona } : {}) };
  const probe = await managed({ type: 'probe', source, config }, 5_000);
  if (probe?.type !== 'probe') throw Error('Adapter probe failed');
  return { config, source, ready: probe.ready };
}
export async function discover(settings: Settings, from: string, frameworkId: string) {
  return Promise.all(sources(settings, from).map(async ({ pin }) => {
    const address = { adapterId: pin.id, frameworkId };
    try {
      const { ready } = await candidate(settings, from, address);
      return { address, pin, ready };
    } catch {
      return { address, pin, reason: 'Unavailable for current framework and configuration' };
    }
  }));
}
export function saveDefault(path: string, address: Address) {
  const settings = readLocal(path);
  save(path, { ...settings, agentDefaults: { ...settings.agentDefaults, [address.frameworkId]: address } });
}
export interface SessionLock {
  choice?: Choice;
  packageName?: string;
  config: Config;
  ready: Ready;
  version: string;
  generation: string;
  ref: string;
  nativeRef?: string;
  opened?: boolean;
  slot?: string;
}
