import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { socialProtocol, validSocial, validSocialResult } from '../packages/aiclaw-host/dist/social.js';
import { socialProtocol as mock, validCommand } from '../packages/aiclaw-host/test/social.mjs';

const { protocol, calls, image, rejectPatches, rejectResults, chain, target } =
  JSON.parse(readFileSync(new URL('../tests/fixtures/aiclaw-mock-social-v1-examples.json', import.meta.url)));
assert.equal(protocol, socialProtocol);
assert.equal(protocol, mock);
assert.deepEqual(calls[4][1].rooms[0], target);
for (const [command, result] of calls) {
  const upload = command.action === 'sendImage';
  const request = upload ? { ...command, image: { attempt: image.attempt, mime: image.mime,
    bytes: Buffer.from(image.base64, 'base64') } } : command;
  assert.equal(validSocial(request, 'local'), true);
  assert.equal(validCommand(command, upload), true);
  assert.equal(validSocialResult(result, command.action), true);
  assert.equal(validSocialResult({ ...result, secret: 'private' }, command.action), false);
  if (upload) {
    assert.equal(validSocial(request, 'another'), false);
    assert.equal(validCommand(request, true), false);
    assert.equal(validCommand(command), false);
  }
}
for (const patch of rejectPatches) {
  const command = { ...calls[6][0], ...patch };
  assert.equal(validSocial(command, 'local'), false);
  assert.equal(validCommand(command), false);
}
for (const bad of rejectResults) assert.equal(validSocialResult(bad, 'findPeople'), false);
assert.deepEqual(chain.map(row => [row.hop, row.wakes]), [[1, 1], [2, 1], [3, 1], [4, 1], [5, 0]]);
console.log(protocol, { calls: calls.length, rejected: rejectPatches.length, rejectedResults: rejectResults.length });
