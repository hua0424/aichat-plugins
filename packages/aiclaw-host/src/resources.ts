import { realpathSync } from 'node:fs';
import type { Address } from '@aiclaw/host-adapter-sdk';
import type { SessionLock, Settings } from './config.js';

export const managementProtocol = 'aiclaw.mock.management.v1';
const keys = ['runtime', 'model', 'directory'] as const;
type Resource = typeof keys[number];
export type Choice = Record<Resource, string>;
type Allowed = Record<Resource, string[]>;
export interface Catalog {
  runtime: Record<string, { frameworkId: string; adapterId?: string }>;
  model: Record<string, string>;
  directory: Record<string, string>;
}
export interface Policy {
  allowed: Allowed;
  defaults: Choice;
}

export function alias(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);
}
export function catalogIds(catalog: Catalog) {
  const ids = {} as Allowed;
  for (const key of keys) {
    ids[key] = Object.keys(catalog[key]);
    if (!ids[key].length || !ids[key].every(alias)) throw Error('Invalid local catalog');
  }
  return ids;
}
export function validChoice(value: unknown, policy: Policy): value is Partial<Choice> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key as Resource)) &&
    keys.every(key => !Object.hasOwn(value, key) || policy.allowed[key].includes((value as Choice)[key]));
}
export function validPolicy(policy: Policy, catalog: Catalog) {
  if (!policy || Object.keys(policy).length !== 2 || !policy.allowed ||
      Object.keys(policy.allowed).length !== keys.length) return false;
  return keys.every(key => {
    const list = policy.allowed[key];
    return Array.isArray(list) && list.every(id => alias(id) && Object.hasOwn(catalog[key], id)) &&
      new Set(list).size === list.length && list.includes(policy.defaults?.[key]);
  }) && validChoice(policy.defaults, policy);
}

export function localAgent(catalog: Catalog, choice: Choice) {
  const { adapterId, frameworkId } = catalog.runtime[choice.runtime];
  return { frameworkId, adapterId, model: catalog.model[choice.model],
    cwd: catalog.directory[choice.directory], permission: 'full' as const };
}

export function resolveAgent(settings: Settings, session?: SessionLock, requested?: Partial<Choice>) {
  const { managed } = settings.aiclawV2;
  let agent = settings.aiclawV2.agent;
  let choice: Choice | undefined;
  if (managed) {
    const { policy, catalog } = managed;
    const locked = session?.choice;
    if (!validPolicy(policy, catalog) || !validChoice(requested ?? {}, policy)) throw Error('Resource unavailable');
    if (session && (!locked || !validChoice(locked, policy) ||
        keys.some(key => !locked[key] || (requested?.[key] && requested[key] !== locked[key]))))
      throw Error('Locked resource unavailable');
    choice = locked ?? { ...policy.defaults, ...requested };
    agent = localAgent(catalog, choice);
    if (session && (session.config.cwd !== realpathSync(agent.cwd) || session.config.model !== agent.model ||
        session.config.address.frameworkId !== agent.frameworkId ||
        (agent.adapterId && session.config.address.adapterId !== agent.adapterId))) throw Error('Locked resource changed');
  }
  const address: Address | undefined = session ? session.config.address : (agent.adapterId !== undefined
    ? { adapterId: agent.adapterId, frameworkId: agent.frameworkId }
    : Object.hasOwn(settings.agentDefaults ?? {}, agent.frameworkId) ? settings.agentDefaults?.[agent.frameworkId] : undefined);
  if (!address || (!session && address.frameworkId !== agent.frameworkId)) throw Error('Adapter selection required');
  // A locked text session cannot supply a missing opt-in or mask a changed grant.
  if (session && session.config.permission === undefined &&
      (agent.adapterId !== 'aiclaw.oar' || agent.frameworkId !== 'opencode' || Object.hasOwn(agent, 'permission')))
    throw Error('Locked OpenCode configuration changed');
  settings.aiclawV2.agent = session ? { ...session.config, ...address } : agent;
  return { address, choice };
}
