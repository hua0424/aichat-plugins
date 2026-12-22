import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { previewStore, previewProtocol, previewLimits } from '../packages/aiclaw-host/test/preview-store.mjs';
import { RunReply } from '../packages/aiclaw-host/examples/preview-client.mjs';

const spec = 'aiclaw-mock-run-preview-v1';
const examples = JSON.parse(readFileSync(new URL(`../tests/fixtures/${spec}-examples.json`, import.meta.url), 'utf8'));
const readDoc = name => readFileSync(new URL(`../docs/${name}.md`, import.meta.url), 'utf8');
assert.ok(readDoc(spec).includes(`(../tests/fixtures/${spec}-examples.json)`));
assert.ok(readDoc('aiclaw-host-preview-acceptance').includes(`(${spec}.md)`));
assert.equal(examples.protocol, previewProtocol);
assert.equal(examples.scope.protocol, previewProtocol);
const { runId } = examples.scope;
const update = fields => ({ ...examples.scope, ...fields });

for (const { case: name, ok, fields } of examples.updateCases) {
  const store = previewStore(Date.now);
  const record = { runId };
  store.update(record, update(fields));
  assert.equal(store.stats.accepted, Number(ok), name);
  assert.deepEqual(store.read(record).events, ok ? [{ seq: fields.seq, ...fields.event }] : [], name);
}

for (const { case: name, type, fields, result } of examples.controlCases) {
  const store = previewStore(Date.now);
  const record = { runId };
  store.update(record, update(examples.updateCases[0].fields));
  if (type === 'mock.preview.update') store.update(record, update(fields));
  else {
    assert.equal(type, 'mock.preview.fence');
    assert.equal(store.fence(record, update(fields)), true, name);
  }
  assert.equal(store.read(record).state, result, name);
}

const store = previewStore(Date.now);
const model = new RunReply(runId);
const record = { runId };
const fields = examples.updateCases[0].fields;
store.update(record, update({ ...fields, seq: 2 }));
assert.deepEqual(store.read(record).events, []);
store.update(record, update(fields));
store.update(record, update(fields));
assert.equal(store.stats.accepted, 2);
const snapshot = store.read(record);
assert.equal(model.apply(snapshot), true);
assert.equal(model.text, fields.event.text.repeat(2));
record.final = { pointer: { runId, state: 'COMPLETED', terminal: true, replyMessageId: 'reply-1' }, text: model.text };
assert.equal(model.apply(store.read(record)), true);
assert.equal(model.apply(snapshot), false);
assert.equal(model.final.replyMessageId, 'reply-1');

const bounded = previewStore(Date.now);
const records = Array.from({ length: previewLimits.runs + 1 }, (_, index) => ({ runId: String(index) }));
for (const run of records) for (let seq = 1; seq <= previewLimits.events; seq++) {
  bounded.update(run, update({ runId: run.runId, seq, event: fields.event }));
}
assert.equal(bounded.read(records.at(-1)).state, 'fallback');
assert.equal(bounded.stats.peakEvents, previewLimits.runs * previewLimits.events);

const errors = new Map([[400, 'INVALID_ARGUMENT'], [401, 'UNAUTHORIZED'], [404, 'RUN_NOT_FOUND'], [405, 'METHOD_NOT_ALLOWED']]);
for (const { case: name, status, code } of examples.readerFailures) assert.equal(errors.get(status), code, name);
console.log(`run preview v1: ${examples.updateCases.length} update vectors, ${examples.controlCases.length} controls, ` +
  `${examples.readerFailures.length} reader error examples, order, terminal dominance and capacity`);
