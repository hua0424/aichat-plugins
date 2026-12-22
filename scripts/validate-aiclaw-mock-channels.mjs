import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { channelProtocol, validCommand, validResult } from '../packages/aiclaw-host/test/channels.mjs';
import { channelProtocol as host, validChannel, completeChoice, configure, resetState, sameVersion,
  sessionKey } from '../packages/aiclaw-host/dist/channels.js';

const examples = JSON.parse(readFileSync(new URL('../tests/fixtures/aiclaw-mock-channels-v1-examples.json', import.meta.url)));
const { protocol, accept, reject, results } = examples;
assert.equal(protocol, channelProtocol);
assert.equal(protocol, host);
for (const command of [...accept, ...reject]) assert.equal(validCommand(command), accept.includes(command));
for (const [action, expected, result] of results)
  assert.equal(validResult(result, action, '6cd197e4-7a93-44c5-bbba-6af963ecc5ac', 'plan'), expected);

const resources = accept[2].resources;
const policy = { allowed: { runtime: ['questions'], model: ['small'], directory: ['project'] }, defaults: resources };
assert.ok(completeChoice(resources, policy));
for (const value of [reject[2].resources, {}, { ...resources, runtime: 'other' }, { ...resources, adapterId: 'other' }])
  assert.equal(completeChoice(value, policy), false);
const stamp = { channelId: 'plan', generation: '1', revision: '1' };
assert.ok(validChannel(stamp));
for (const extra of [{ actorId: 'alice' }, { generation: 1 }, { revision: '01' }, { channelId: '' }])
  assert.equal(validChannel({ ...stamp, ...extra }), false);
const initial = { ...stamp, locked: false };
const selected = configure(initial, resources);
assert.equal(sameVersion(selected, stamp), false);
const next = resetState({ ...selected, locked: true });
assert.deepEqual(next, results[0][2].state);
assert.equal(resetState({ ...selected, generation: '9007199254740993' }).generation, '9007199254740994');
const key = channel => sessionKey({ roomId: 'team', channel });
assert.equal(key(initial), key(selected));
assert.equal(new Set([key(next), key(initial), key({ ...initial, channelId: 'main' }), key(undefined)]).size, 4);
console.log(protocol, { commands: accept.length + reject.length, results: results.length, choices: 5, versions: 5 });
