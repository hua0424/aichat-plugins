# Source from either entrypoint before touching a workspace. Resolve the
# executable once, then test it in an empty directory outside packageManager.
check_pnpm() {
  local preload="$1" tool actual empty
  tool="${AICLAW_PNPM:-$(type -P pnpm || true)}"
  actual=missing
  if [[ -n "$tool" && -f "$tool" ]]; then
    actual=not-executable
    if [[ -x "$tool" ]]; then
      tool=$(readlink -f "$tool")
      empty=$(mktemp -d /tmp/aiclaw-tool.XXXXXXXX)
      actual=$(cd "$empty" && env -i HOME="$empty" PATH="$PATH" COREPACK_ENABLE_NETWORK=0 \
        COREPACK_ENABLE_PROJECT_SPEC=0 pnpm_config_manage_package_manager_versions=false \
        pnpm_config_offline=true NODE_OPTIONS="--require=\"$preload\"" "$tool" --version 2>/dev/null) || actual=unavailable
      rm -rf -- "$empty"
      [[ "$actual" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || actual=unavailable
    fi
  fi
  if [[ "$actual" != 11.9.0 ]]; then
    echo "pnpm expected 11.9.0, actual $actual. Set AICLAW_PNPM to the absolute path of preinstalled pnpm 11.9.0." >&2
    return 1
  fi
  checked_pnpm=$tool
  echo "pnpm preflight $actual"
}
