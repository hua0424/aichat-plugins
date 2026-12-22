#!/usr/bin/env bash
# From the checked-out fixed head. Keep local raw logs private.
set -euo pipefail
umask 077
test "$(uname -s)" = Linux
test "$(id -u)" != 0
test "$(node -v)" = v24.14.0
source packages/aiclaw-host/compat/pnpm-check.sh
check_pnpm "$PWD/packages/aiclaw-host/compat/offline.cjs"
export SOURCE_SHA
SOURCE_SHA=$(git rev-parse HEAD)
base=40d1577cc3dc76f92223271deec2438c16be364e
git merge-base --is-ancestor "$base" "$SOURCE_SHA"
git diff --check "$base" "$SOURCE_SHA"
root=$(mktemp -d)
echo "Local results under $root"
mkdir "$root/source" "$root/external" "$root/tools"
ln -s "$checked_pnpm" "$root/tools/pnpm"
export PATH="$root/tools:$PATH"
unset AICLAW_PNPM
check_pnpm "$PWD/packages/aiclaw-host/compat/offline.cjs"
test "$checked_pnpm" = "$(readlink -f "$root/tools/pnpm")"
git archive "$SOURCE_SHA" | tar xf - -C "$root/source"
cd "$root/source"
export COREPACK_ENABLE_NETWORK=0 pnpm_config_offline=true pnpm_config_workspace_concurrency=1 pnpm_config_manage_package_manager_versions=false
host=packages/aiclaw-host
run() {
  local suite=$1 code=0
  shift
  echo "$(date -u +%FT%TZ) $suite start $(cut -d' ' -f1 /proc/loadavg)" | tee -a "$root/summary"
  "$@" > "$root/$suite.log" 2>&1 || code=$?
  echo "$(date -u +%FT%TZ) $suite exit=$code $(cut -d' ' -f1 /proc/loadavg)" | tee -a "$root/summary"
  if ((code != 0)); then touch "$root/failed"; fi
}
syntax() {
  local file
  for file in packages/host-adapter-sdk/dist/*.js packages/host-echo/dist/*.js "$host"/dist/*.js "$host"/examples/*.mjs \
    "$host"/test/*.mjs "$host"/compat/*.{mjs,cjs} "$host"/native/*.{mjs,js} scripts/validate-aiclaw*.mjs; do
    node --check "$file" || return 1
    echo "$file"
  done
  for file in scripts/validate-aiclaw*.py; do
    python3 -B -c 'import pathlib, sys; compile(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"), sys.argv[1], "exec")' "$file" || return 1
    echo "$file"
  done
  bash -n "$host/native/linux-suite.sh" && bash -n "$host/compat/verify.sh" && bash -n "$host/compat/pnpm-check.sh"
}
mkdir "$root/temp"
external() {
  (cd "$root/external" && tar xf ../kit.tar && bash verify.sh)
}
(
export TEMP="$root/temp" TMP="$root/temp" TMPDIR="$root/temp"
export NODE_OPTIONS="--require=\"$PWD/packages/aiclaw-host/compat/offline.cjs\""
{
  echo "$SOURCE_SHA"
  uname -smr
  node -v
  npm --version
  pnpm -v
  sha256sum pnpm-lock.yaml
  python3 --version
  script --version
  tar --version | head -1
} | tee "$root/summary"
run install pnpm install --offline --frozen-lockfile --ignore-scripts
[[ ! -e "$root/failed" ]] || exit 1
run build pnpm build
run lint pnpm lint
run syntax syntax
run sdk-pack node "$host/compat/pack.mjs" "$root/kit"
unset NODE_OPTIONS
run sdk-external external
run native-pack node "$host/native/pack.mjs" linux "$root/native"
)
run native-consume node "$root/native/consume.mjs" linux "$SOURCE_SHA"
for file in scripts/validate-aiclaw*.py; do run "$(basename "$file")" python3 "$file"; done
for file in scripts/validate-aiclaw-mock-*.mjs; do run "$(basename "$file")" node "$file"; done
run agent-compatibility node --test "$host/test/agent-compatibility.test.mjs"
run host node --test --test-concurrency=1 "$host"/test/*.test.mjs
(cd "$root" && sha256sum summary *.log > SHA256SUMS)
[[ ! -e "$root/failed" ]]
