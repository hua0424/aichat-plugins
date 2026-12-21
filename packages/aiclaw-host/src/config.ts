import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Address, Ready } from '@aiclaw/host-adapter-sdk';
import type { AdapterSource, LocalConfig, PackagePin } from './execution.js';
import { managed } from './managed.js';
import { saveBytes } from './storage.js';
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
  mockRunCancel?: boolean;
  agent: Omit<LocalConfig, 'address' | 'persona'> & { frameworkId: string; adapterId?: string };
  oarRuntimes?: string[];
}
interface LocalSettings {
  mockHost?: { runCancel?: boolean; social?: boolean; images?: boolean; groups?: boolean; channels?: boolean; origin: string; hostId: string; hostKey: string; catalogs: Record<string, Catalog>; oarRuntimes?: string[] };
  enabledAdapters?: PackagePin[];
  agentDefaults?: Record<string, Address>;
  aiclawV2?: InstanceSettings;
  aiclawV2Instances?: Record<string, InstanceSettings>;
}
export type Settings = LocalSettings & { aiclawV2: InstanceSettings };
const id = /^[a-z][a-z0-9._-]{0,127}$/;

// Keep offsets stable so configure can edit only the selected address.
// Quoted URLs and escaped quotes are ordinary JSON, not comments.
function uncomment(text: string) {
  return text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith('/') ? ' '.repeat(token.length) : token);
}

export function readLocal(path: string): LocalSettings {
  return JSON.parse(uncomment(readFileSync(path, 'utf8')));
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
  const { agent, managed: managedInstance } = settings.aiclawV2;
  const textOnly = !managedInstance && !Object.hasOwn(agent, 'permission') &&
    agent.adapterId === 'aiclaw.oar' && agent.frameworkId === 'opencode' &&
    address.adapterId === agent.adapterId && address.frameworkId === agent.frameworkId && !source?.runtimes;
  if (!source || !id.test(address.frameworkId) || (!textOnly && permission !== 'full') ||
      typeof model !== 'string' || !model || !isAbsolute(cwd)) throw Error('Invalid local agent configuration');
  const canonical = realpathSync(cwd);
  if (!statSync(canonical).isDirectory()) throw Error('Invalid working directory');
  const config: LocalConfig = { address, cwd: canonical, model, ...(textOnly ? {} : { permission }), ...(persona ? { persona } : {}) };
  const probe = await managed({ type: 'probe', source, config }, textOnly ? 20_000 : 5_000);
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
  const text = readFileSync(path, 'utf8');
  const clean = uncomment(text);
  const settings: LocalSettings = JSON.parse(clean);
  // JSON.parse validates the grammar. Locate direct object members, ignoring
  // punctuation in strings and unrelated nested keys.
  function member(start: number, name: string) {
    const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]/g;
    tokens.lastIndex = start + 1;
    let depth = 0;
    let found = -1;
    let key = false;
    for (let m; (m = tokens.exec(clean));) {
      const token = m[0];
      if (!depth && (token === ',' || token === '}')) {
        if (found >= 0) return [found, m.index] as const;
        if (token === '}') break;
      }
      if (!depth && token.startsWith('"')) key = JSON.parse(token) === name;
      if (!depth && token === ':' && key) found = tokens.lastIndex;
      if (token === '{' || token === '[') depth++;
      if (token === '}' || token === ']') depth--;
    }
  }
  const root = clean.indexOf('{');
  const defaults = member(root, 'agentDefaults');
  const insert = (at: number, name: string, value: object, comma: boolean) =>
    text.slice(0, at + 1) + JSON.stringify(name) + ':' + JSON.stringify(value) + (comma ? ',' : '') + text.slice(at + 1);
  let next: string;
  if (!defaults) next = insert(root, 'agentDefaults', { [address.frameworkId]: address }, !!Object.keys(settings).length);
  else {
    if (!settings.agentDefaults || typeof settings.agentDefaults !== 'object' || Array.isArray(settings.agentDefaults))
      throw Error('Invalid defaults');
    const at = clean.indexOf('{', defaults[0]);
    const prior = member(at, address.frameworkId);
    next = prior ? text.slice(0, prior[0]) + JSON.stringify(address) + text.slice(prior[1]) :
      insert(at, address.frameworkId, address, !!Object.keys(settings.agentDefaults).length);
  }
  const saved = JSON.parse(uncomment(next)).agentDefaults[address.frameworkId];
  if (saved.adapterId !== address.adapterId || saved.frameworkId !== address.frameworkId) throw Error('Invalid default');
  saveBytes(path, next);
}
export interface SessionLock {
  choice?: Choice;
  packageName?: string;
  config: LocalConfig;
  ready: Ready;
  version: string;
  generation: string;
  ref: string;
  nativeRef?: string;
  opened?: boolean;
  slot?: string;
}
