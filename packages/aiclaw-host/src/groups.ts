import { opaque } from './protocol.js';
import { fields } from './questions.js';

export const groupProtocol = 'aiclaw.mock.groups.v1';

export function revocations(input: unknown, id: string, epoch: string): string[] | undefined {
  if (fields(input, 'protocol', 'aiclawId', 'connectionEpoch', 'deliveries') &&
      input.protocol === groupProtocol && input.aiclawId === id && input.connectionEpoch === epoch &&
      Array.isArray(input.deliveries) && input.deliveries.every(opaque)) return input.deliveries;
}

export interface Permit {
  deliveryId: string;
  runId: string;
  connectionEpoch: string;
  stage: 'go' | 'start';
}
export function matchesPermit(input: unknown, permit: Permit) {
  return fields(input, 'protocol', ...Object.keys(permit)) && input.protocol === groupProtocol &&
    Object.entries(permit).every(([key, value]) => input[key] === value);
}
