import { fields } from './questions.js';
import { opaque } from './protocol.js';

export const cancelProtocol = 'aiclaw.mock.run-cancel.v1';
export function validCancel(value: unknown, epoch: string) {
  return fields(value, 'protocol', 'connectionEpoch', 'runId', 'deliveryId', 'triggerUserId') &&
    value.protocol === cancelProtocol && value.connectionEpoch === epoch &&
    opaque(value.runId) && opaque(value.deliveryId) && opaque(value.triggerUserId);
}
