#!/usr/bin/env bash
# Run in a fresh unpacked kit. Do not inherit user configuration or a pnpm store.
set -euo pipefail
umask 077
source ./pnpm-check.sh
check_pnpm "$PWD/offline.cjs"
if [[ ${1:-} != isolated ]]; then
  mkdir tools home
  ln -s "$(readlink -f "$(command -v node)")" tools/node
  ln -s "$checked_pnpm" tools/pnpm
  exec env -i HOME="$PWD/home" PATH="$PWD/tools:/usr/bin:/bin" COREPACK_ENABLE_NETWORK=0 pnpm_config_manage_package_manager_versions=false bash verify.sh isolated
fi
export NODE_OPTIONS="--require=\"$PWD/offline.cjs\""
test "$checked_pnpm" = "$(readlink -f tools/pnpm)"
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
(
  cd author
  pnpm install --offline --ignore-scripts
  node_modules/.bin/tsc
  node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { adapter } from '@example/aiclaw-echo';
for (const name of ['@botiverse/oar', '@aiclaw/host']) {
  await assert.rejects(import(name), { code: 'ERR_MODULE_NOT_FOUND' });
}
const config = { address: { adapterId: adapter.id, frameworkId: 'echo' }, model: 'echo',
  permission: 'full', cwd: process.cwd() };
const ready = await adapter.probe(config);
assert.equal(ready.ok, true);
const session = await adapter.open(config, ready, { kind: 'create' });
const events = [];
const key = { runId: 'r', generation: '1', executionId: 'e', attempt: 'a' };
const end = await session.run(key, { text: 'hello', images: [] }, event => events.push(event));
assert.deepEqual(events, [{ seq: 1, kind: 'text_delta', messageId: 'echo', text: 'hello' }]);
assert.deepEqual(end, { kind: 'completed', text: 'hello', evidence: { ref: '["e","a"]' } });
await session.close();
await assert.rejects(session.run(key, { text: 'hello', images: [] }, () => {}));
JS
  pnpm pack
)
cd lab
pnpm install --offline --ignore-scripts
pnpm add --offline --ignore-scripts ../author/example-aiclaw-echo-1.0.0.tgz
node_modules/.bin/tsc --noEmit --strict --target es2022 --module nodenext consumer.ts
unset NODE_OPTIONS
CHECK_UNINSTALL=1 node --test --test-concurrency=1 compat.mjs
