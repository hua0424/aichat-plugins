import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { groupProtocol, validGroupCommand, mentionsTarget } from '../packages/aiclaw-host/test/groups.mjs';
import { groupProtocol as host, matchesPermit, revocations } from '../packages/aiclaw-host/dist/groups.js';

const data = JSON.parse(readFileSync(new URL('../tests/fixtures/aiclaw-mock-groups-v1-examples.json', import.meta.url)));
const { protocol, accept, reject, mentions, revoked, badRevocations, permit, badPermits } = data;
assert.equal(protocol, groupProtocol);
assert.equal(protocol, host);
for (const command of [...accept, ...reject]) assert.equal(validGroupCommand(command), accept.includes(command));
for (const [valid, list] of mentions) assert.equal(mentionsTarget(list, 'first'), valid);
assert.deepEqual(revocations(revoked, 'first', 'e'), ['d']);
for (const extra of badRevocations) assert.equal(revocations({ ...revoked, ...extra }, 'first', 'e'), undefined);
const request = { deliveryId: 'd', runId: 'r', connectionEpoch: 'e', stage: 'go' };
assert.ok(matchesPermit(permit, request));
for (const extra of badPermits) assert.equal(matchesPermit({ ...permit, ...extra }, request), false);
console.log(protocol, { commands: accept.length + reject.length, mentions: mentions.length,
  revocations: 1 + badRevocations.length, permits: 1 + badPermits.length });
