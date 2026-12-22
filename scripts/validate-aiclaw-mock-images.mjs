import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validCommand } from '../packages/aiclaw-host/test/channels.mjs';
import { imageProtocol as server, maxImage } from '../packages/aiclaw-host/test/images.mjs';
import { imageProtocol, trigger, sha, attachmentLimit, imageResultDigest } from '../packages/aiclaw-host/dist/protocol.js';
import { validOutput } from '../packages/aiclaw-host/dist/images.js';

const data = JSON.parse(readFileSync(new URL('../tests/fixtures/aiclaw-mock-images-v1-examples.json', import.meta.url)));
const { protocol, message, trigger: input, output, result, rejectMessages, rejectMetadata, rejectOutput } = data;
assert.equal(protocol, server);
assert.equal(protocol, imageProtocol);
assert.equal(attachmentLimit, maxImage);
assert.equal(validCommand(message), false);
assert.equal(validCommand(message, true), true);
for (const change of rejectMessages) assert.equal(validCommand({ ...message, ...change }, true), false);
assert.equal(trigger(input), undefined);
assert.equal(sha(JSON.stringify(input)), data.triggerDigest);
assert.deepEqual(trigger(input, true).message.body, input.message.body);
const [meta] = input.message.body.images;
assert.deepEqual(message.images, [meta.attachmentId]);
for (const change of rejectMetadata) {
  const wrong = structuredClone(input);
  Object.assign(wrong.message.body.images[0], change);
  assert.equal(trigger(wrong, true), undefined);
}
const wrong = structuredClone(input);
wrong.message.body.protocol = 'v0';
assert.equal(trigger(wrong, true), undefined);
wrong.message.kind = 'TEXT';
assert.equal(trigger(wrong, true), undefined);
const image = { mime: output.mime, attempt: output.attempt, bytes: Buffer.from(output.base64, 'base64') };
assert.ok(validOutput(image, 'attempt'));
for (const change of rejectOutput) assert.equal(validOutput({ ...image, ...change }, 'attempt'), false);
assert.equal(image.bytes.length, meta.byteSize);
assert.equal(sha(image.bytes), meta.sha256);
assert.equal(result.state, 'COMPLETED');
assert.equal(result.result.kind, 'IMAGE');
assert.notEqual(result.result.body.attachmentId, meta.attachmentId);
assert.equal(imageResultDigest(image.mime, image.bytes.length, meta.sha256), data.resultDigest);
console.log(protocol, { messages: 1 + rejectMessages.length, metadata: 1 + rejectMetadata.length,
  outputs: 1 + rejectOutput.length, digests: 2 });
