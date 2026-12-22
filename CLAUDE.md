# CLAUDE.md

本文件说明 `aichat-plugins` V2 的构建、架构、协议与关键不变量。

## Overview

`aichat-plugins` is a pnpm monorepo (Node 24 ESM + `pnpm@11.9.0`) implementing the AIClaw V2 Host and adapter SPI that connect to HuLa-Server V2 over `/api/v2/plugin/*` and `/ws/plugin` (`v:2`):

- **`packages/aiclaw-host` (`@aiclaw/host@1.0.0`)**: CLI (`aiclaw-host`), persistent single-slot execution ledger, V2 HTTP/WS transport, built-in OAR `0.147.0` wrapper (`src/oar.ts`, `src/opencode.ts`), process supervision (`native/`), SDK packaging/compat harness (`compat/`), and loopback mock suites (`test/`, `examples/`).
- **`packages/host-adapter-sdk` (`@aiclaw/host-adapter-sdk@1.0.0`)**: Standalone local adapter SPI type package (`spiVersion: 1`) with zero OAR/Host dependency.
- **`packages/host-echo` (`@example/aiclaw-echo@1.0.0`)**: Minimal direct third-party adapter example depending only on `@aiclaw/host-adapter-sdk`.

V1 packages (`@aichat/node`, `aichat-claw`), `docs/dsh-driver.md`, `0.3.5` historical drafts/`validate-aiclaw-contract.py`, and the retired `#552` draft `docs/aiclaw-real-plugin-issue-draft.md` (whose completion gates were merged into `docs/aiclaw-server-v2-verification.md`) were removed in `#584` and remain accessible in Git history (`a4b6784e`).

## Development Commands

Run from repo root:

```bash
# Frozen install
pnpm install --frozen-lockfile

# Build all 3 packages (respects workspace deps)
pnpm build

# Type-check all 3 packages
pnpm lint

# Dev mode (builds @aiclaw/host dependency chain and runs dist/cli.js start)
pnpm dev

# Run Host tests
pnpm test:run

# Run all 9 active loopback mock protocol validators
pnpm run validate:mock

# Full clean-archive Linux verification (install, build, lint, syntax, sdk-pack/external, native-pack/consume, mock validators, host tests)
bash packages/aiclaw-host/native/linux-suite.sh
```

CLI subcommands (`packages/aiclaw-host/src/cli.ts`): `discover`, `configure`, `doctor`, `start`, `serve`, `reconcile`. Local configuration lives at `$AICHAT_HOME/config.jsonc` (default `~/.aichat/config.jsonc`); see `.env.example`.

## Architecture & Protocol

- **Production V2 protocol** (`packages/aiclaw-host/src/host.ts`, `src/protocol.ts`):
  - HTTP: `POST /api/v2/plugin/session`, `GET /api/v2/plugin/profile`, `POST /api/v2/realtime/tickets`, `POST /api/v2/plugin/runs/{runId}/result`, `GET/HEAD /api/v2/plugin/deliveries/{deliveryId}/attachments/{attachmentId}/content`.
  - WS (`/ws/plugin`, JSON `{v:2,type,requestId?,payload}`): `ws.auth`, `ws.ready`, `ws.ping`/`ws.pong`, `ws.reconnect`, `ws.error`, `aiclaw.trigger`, `aiclaw.received`, `aiclaw.receipt.query`/`aiclaw.receipt`, `aiclaw.config.updated`, `run.heartbeat`, `run.query`/`run.snapshot`, `history.sessions.*`/`history.records.*`.
- **Active loopback mock extension protocols** (explicitly negotiated, loopback only): `markdown-result`, `run-preview`, `questions`, `run-cancel`, `management`, `channels`, `groups`, `images`, `social` — specs in `docs/aiclaw-mock-*-v1.md`, JSON fixtures in `tests/fixtures/*-examples.json`, and validators in `scripts/validate-aiclaw-mock-*`.
- **Packaging**:
  - `packages/aiclaw-host/compat/pack.mjs` builds the offline SDK compatibility kit (`kit.tar`) and requires root `node_modules/typescript` (keep `typescript` in root `devDependencies` and `shamefully-hoist=true` in `.npmrc`).
  - `packages/aiclaw-host/native/pack.mjs` builds private OS release candidates and asserts exact `@botiverse/oar@0.147.0`, `ws@8.19.0`, and `closure.size === 24` runtime dependencies — always prune `pnpm-lock.yaml` in place instead of regenerating from scratch.

## Key Invariants

1. **Host Adapter SPI v1:** Adapters are addressed by `(adapterId, frameworkId)`, explicitly enabled in `enabledAdapters` with pinned versions, and loaded only with matching `spiVersion === 1`. Direct adapters must never depend on `@botiverse/oar` or `@aiclaw/host`.
2. **Single-slot CAS & persistent GO:** Every delivery is persisted before `aiclaw.received`. Execution happens only after matching `RECEIVED`, config version floor verification, session lock check, and durable `go_committed`. Each delivery triggers at most one prompt.
3. **Stop evidence & no force-unlock:** Missing termination evidence keeps the session slot in `recovering` and reports non-terminal `UNKNOWN_AFTER_RESTART`. Normal `reconcile` is read-only; `--stop` requires exclusive lock and verified process identity (Linux `pidfd`).
4. **Minimal executor environment:** Server credentials, Bearer tokens, tickets, and HTTP clients stay inside the Host process; managed executors receive only allowlisted env vars and scoped IPC.
5. **#582 Linux Agent compatibility:** Isolated OpenCode text mode (`src/opencode.ts`, `test/opencode-text.test.mjs`) and Codex app-server turn/question/completion handling (`src/oar.ts`, `test/agent-compatibility.test.mjs`, `test/native-protocol.mjs`) remain under `packages/aiclaw-host`.
6. **Doc validator assertions:** `scripts/validate-aiclaw-mock-markdown-result.py` checks links across 8 active docs (`docs/aiclaw-mock-markdown-result-v1.md`, `README.md`, `docs/aiclaw-server-v2-{design,verification,handoff}.md`, `docs/aiclaw-host-adapter-{design,quickstart}.md`, `docs/aiclaw-host-markdown-acceptance.md`) and requires `(../tests/fixtures/aiclaw-mock-markdown-result-v1-examples.json)`; `scripts/validate-aiclaw-mock-run-preview.mjs` requires `(../tests/fixtures/aiclaw-mock-run-preview-v1-examples.json)` in `docs/aiclaw-mock-run-preview-v1.md` and `(aiclaw-mock-run-preview-v1.md)` in `docs/aiclaw-host-preview-acceptance.md`.
