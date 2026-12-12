import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { alias, validChoice, type Choice, type Policy } from './resources.js';
import { fields } from './questions.js';

export const channelProtocol = 'aiclaw.mock.channels.v1';
export interface ChannelVersion {
  channelId: string;
  generation: string;
  revision: string;
}
export interface ChannelState extends ChannelVersion {
  resources?: Choice;
  sessionRef?: string;
  locked: boolean;
}
export type ChannelResult = { error: string } | { state: ChannelState } |
  { deliveryId: string; sessionRef: string; warning?: 'SHARED_DIRECTORY' };
export interface ChannelLedger {
  states: Record<string, ChannelState>;
  nativeOwners: Record<string, string>;
  receipts: Record<string, { scope: string; digest: string; result: ChannelResult }>;
}

export const channelKey = (room: string, id: string) => JSON.stringify([room, id]);
export function sessionKey(input: { roomId: string; channel?: ChannelVersion }) {
  const { roomId, channel } = input;
  return channel ? '@' + JSON.stringify([roomId, channel.channelId, channel.generation]) : '#' + roomId;
}

const counter = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,63}$/.test(value);
export function validChannel(value: unknown): value is ChannelVersion {
  return fields(value, 'channelId', 'generation', 'revision') && alias(value.channelId) &&
    counter(value.generation) && counter(value.revision);
}
export function completeChoice(value: unknown, policy: Policy): value is Choice {
  return validChoice(value, policy) && Object.keys(value).length === 3;
}
export function sameVersion(state: ChannelVersion, expected: ChannelVersion) {
  return state.generation === expected.generation && state.revision === expected.revision;
}
export function resetState(state: ChannelState): ChannelState {
  return { channelId: state.channelId, generation: String(BigInt(state.generation) + 1n),
    revision: String(BigInt(state.revision) + 1n), locked: false };
}
export function configure(state: ChannelState, resources: Choice): ChannelState {
  return { ...state, revision: String(BigInt(state.revision) + 1n), resources, sessionRef: state.sessionRef ?? randomUUID() };
}
export function directory(path: string) {
  try { return realpathSync(path); } catch { return undefined; }
}
