# CLAUDE.md

Guide for working in `aichat-plugins` (AIChat V2 Host Core, Scheme A).

## Overview

`aichat-plugins` is a single-package Node 24 ESM TypeScript repository (`pnpm@11.9.0`) implementing the **Host → Bot** two-tier Host Core over `@botiverse/oar@0.158.0+`, `ws`, and built-in `node:sqlite`.

Canonical architecture & wire contract live in `huaaichat/aichatoverview`:
- `GLOSSARY.md`
- `docs/adr/0016-host-bot-two-tier-architecture-and-oar-plugin-redesign.md`
- `docs/design/host-bot-architecture.md`

## Architecture (3 Core Modules + 2 External Seams)

- **External Seam 1 — `HostServerPort`** (`src/ports/host-server-port.ts`):
  - Production: `HttpWsServerAdapter` (`src/adapters/http-ws-server-adapter.ts`) speaking `/api/v2/host/*` and `/ws/host` (`v:2`).
  - Test double: `InMemoryServerAdapter` (`tests/fakes/in-memory-server-adapter.ts`).
- **External Seam 2 — `RuntimeEnginePort`** (`src/ports/runtime-engine-port.ts`):
  - Production: `OarRuntimeAdapter` (`src/adapters/oar-runtime-adapter.ts`) wrapping `@botiverse/oar@0.158.0+` (`userShellEnvironment`, `orient({ depth: 'account' })`, `listModels` in clean empty temp `cwd`, `session.configure` / dispose+resume, native `session.abort()` / `dispose()`, and `createRuntimeRegistry([...defaultRuntimes.list(), ...loadedExtraRuntimes])`).
  - Test double: `FakeRuntimeAdapter` (`tests/fakes/fake-runtime-adapter.ts`, backed by `@botiverse/oar/testing` `scriptedRuntime`).
- **Core Module 1 — `WorkspaceResolver`** (`src/core/workspace-resolver.ts`):
  - Pure deterministic Scope → `(roomKey, cwd)` mapping (`master`, `friend/<peerAccountId>`, `group/<groupId>/main`, `group/<groupId>/topic/<topicId>`) with a single `^[A-Za-z0-9_-]{1,64}$` segment whitelist.
- **Core Module 2 — `HostStateStore`** (`src/core/host-state-store.ts`):
  - `node:sqlite` (`DatabaseSync`, WAL) with strictly 3 tables: `host_meta`, `bot_sessions` (PK `(bot_id, room_key, context_generation)`), and `deliveries_and_runs` (also serving `history.query` via `prompt_text`).
- **Core Module 3 — `HostRuntime`** (`src/core/host-runtime.ts`):
  - Multi-Bot concurrency, per-`(botId, roomKey)` FIFO serialization, 60s idempotent `delivery.ack` handover, heartbeats, full-text SQLite persistence and UTF-8 inline/Markdown routing, HTTP-only terminal outbox, restart recovery (`UNKNOWN_AFTER_RESTART`), `run.query`, and `history.query`.
- **CLI** (`src/cli/config.ts`, `src/cli/main.ts`):
  - `$AICHAT_HOME/host.json` + `AICHAT_HOME` / `AICHAT_SERVER_URL` / `AICHAT_HOST_ID` / `AICHAT_HOST_SECRET` env overrides; strictly 2 commands: `start` and `doctor`.

## Key Invariants

1. **No forbidden components**: Do NOT add `ProcessGuard` (`job.exe`/PGID), `bot.sync`, `GET /api/v2/host/bots`, local `bots` cache table, separate `turn_history` table, regex secret redactor, `delivery.receipt.query`, or WS `run.result`.
2. **Wire alignment with `HuLa-Server` V2 (`#600`)**:
   - Initial async `host.catalog.report` after `ws.ready` omits `requestId`; replies to `host.scan.request` echo `requestId`.
   - `run.snapshot` is read-only status refresh; terminal results are submitted **only** via HTTP `POST /api/v2/host/runs/{runId}/result`.
   - `catalogVersion` and `contextGeneration` are handled as strings.
   - HTTP result submission `401` and `403` during Host disable/session revocation are `RETRYABLE` — never drop local `outbox_pending = 1` entries so they flush once the Host is re-enabled and re-authenticated. Permanent upload errors (including `403`) clear the pending flag and preserve the full local reply.
3. **Data safety**: Framework switching increments `contextGeneration` to open a fresh `nativeSessionId` without deleting workspace files or `deliveries_and_runs` history. Deleting a Bot or Host never `rm -rf`s disk workspaces.

## Commands

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm test:run
```
