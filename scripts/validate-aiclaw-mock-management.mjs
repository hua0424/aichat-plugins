import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { managementProtocol, validPolicy, validChoice } from '../packages/aiclaw-host/src/resources.ts';
import { managementProtocol as mock, validPolicy as acceptPolicy, validResources } from '../packages/aiclaw-host/test/management.mjs';
import { validPage } from '../packages/aiclaw-host/test/history-rpc.mjs';

const examples = JSON.parse(readFileSync(new URL('../tests/fixtures/aiclaw-mock-management-v1-examples.json', import.meta.url)));
const { inventory, command: { policy }, accept, reject, pages, invalidPages } = examples;
assert.equal(managementProtocol, examples.protocol);
assert.equal(mock, examples.protocol);
const catalog = Object.fromEntries(Object.entries(inventory).map(([key, ids]) =>
  [key, Object.fromEntries(ids.map(id => [id, id]))]));
for (const [value, expected] of [[policy, true], [{ ...policy, defaults: { ...policy.defaults, model: 'other' } }, false],
  [{ ...policy, allowed: { ...policy.allowed, runtime: ['direct', 'bad'] } }, false]]) {
  assert.equal(validPolicy(value, catalog), expected);
  assert.equal(acceptPolicy(value, inventory), expected);
}
for (const item of [...accept, ...reject]) {
  assert.equal(validChoice(item, policy), accept.includes(item));
  assert.equal(validResources(item, policy), accept.includes(item));
}
for (const page of [...pages, ...invalidPages])
  assert.equal(validPage(page, true, 20, id => ['run-1', 'run-2'].includes(id)), pages.includes(page));
console.log(mock, { policies: 3, choices: accept.length + reject.length, pages: pages.length + invalidPages.length });
