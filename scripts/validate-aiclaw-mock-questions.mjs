import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { questionProtocol, validQuestions, validAnswer } from '../packages/aiclaw-host/src/questions.ts';
import { questionProtocol as mockProtocol, validSubmission } from '../packages/aiclaw-host/test/question-rpc.mjs';

const examples = JSON.parse(readFileSync(new URL('../tests/fixtures/aiclaw-mock-questions-v1-examples.json', import.meta.url)));
const { card, accept, reject, invalidQuestions, invalidOverrides } = examples;
assert.equal(questionProtocol, examples.protocol);
assert.equal(mockProtocol, questionProtocol);
assert.equal(validQuestions(card.questions), true);
assert.equal(validQuestions([...card.questions, card.questions[0]]), false);
for (const input of accept) {
  assert.equal(input.interactionId, card.interactionId);
  assert.equal(validSubmission(input), true);
  if (input.action === 'answer') assert.equal(validAnswer(card.questions, input.answer), true);
}
for (const input of reject) assert.equal(validSubmission(input), false);
for (const question of invalidQuestions) assert.equal(validQuestions([question]), false);
for (const patch of invalidOverrides) {
  const answer = { kind: 'answered', values: { ...accept[0].answer.values, ...patch } };
  assert.equal(validAnswer(card.questions, answer), false);
}
console.log(questionProtocol, { accepted: accept.length, invalidEnvelopes: reject.length,
  invalidQuestions: invalidQuestions.length + 1, invalidAnswers: invalidOverrides.length });
