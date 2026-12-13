// Only the OAR layer. The Host deliberately refuses unverified full access.
import { defaultRuntimes, promptAndWait } from '@botiverse/oar';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const cwd = process.env.HOME;
assert.equal(process.env.PATH, cwd);
assert.equal(process.cwd(), cwd);
const runtime = defaultRuntimes.require('opencode').withPlacement('isolated');
const installation = await runtime.installation({ env: { OAR_OPENCODE_BIN: join(cwd, 'opencode') } });
assert.equal(installation.command, join(cwd, 'opencode'));
assert.equal(installation.version, '1.18.30');
assert.ok(runtime.sessionCapabilities(installation).refusedSessionOptions.userQuestions);
assert.notEqual(runtime.resumedSessionOptions?.systemPrompt?.provided, 'immediate');
let resume;
for (const [input, expected] of [['ask', '走哪条路？'], ['海岸', '海岸行程']]) {
  const session = await runtime.session(installation, { cwd, model: 'fixture/model', resume });
  try {
    assert.equal(session.placement, 'isolated');
    assert.equal(session.id, 'synthetic-thread');
    const result = await promptAndWait(session, input);
    assert.equal(result.kind, 'ended');
    assert.equal(result.outcome.kind, 'completed');
    assert.equal(result.text, expected);
    resume = session.id;
  } finally {
    await session.dispose();
    assert.ok(session.records().some(r => r.kind === 'response' && r.body.kind === 'exited'));
  }
}
