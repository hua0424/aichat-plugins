# aichat-plugins

AIChat V2 **Host Core** — 单核心包实现 **1 Host → N Bots** 多路复用，基于 `@botiverse/oar@0.158.0+` 与 `node:sqlite` 对接 `HuLa-Server` V2（`/api/v2/host/*` + `/ws/host`）。

> 规范冻结文档位于 [`huaaichat/aichatoverview`](https://github.com/huaaichat/aichatoverview)：`GLOSSARY.md`、`docs/adr/0016-host-bot-two-tier-architecture-and-oar-plugin-redesign.md`、`docs/design/host-bot-architecture.md`。

## 目录结构

```text
aichat-plugins/
├── src/
│   ├── cli/                        # 极简 2 命令 CLI（start / doctor）与配置解析
│   │   ├── config.ts
│   │   └── main.ts
│   ├── ports/                      # 2 条外部接缝接口
│   │   ├── host-server-port.ts
│   │   └── runtime-engine-port.ts
│   ├── adapters/                   # 生产适配器（每接缝 1 个）
│   │   ├── bot-capability-mcp-bridge.ts  # 每个会话的 MCP 工具与活跃轮次上下文
│   │   ├── http-ws-server-adapter.ts
│   │   ├── wire.ts                 # 触发与上下文共享附件和 MIXED 解析
│   │   └── oar-runtime-adapter.ts
│   ├── core/                       # 内部核心模块
│   │   ├── host-runtime.ts         # 1 Host -> N Bots 调度、交接防重、心跳与 HTTP Outbox
│   │   ├── run-scheduler.ts        # 按 Bot 和房间串行执行，限制全局并发与队列深度
│   │   ├── text-limits.ts          # 文本截断和错误信息清理
│   │   ├── progress-window.ts      # 流式进度的 UTF-8 尾部滑窗
│   │   ├── send-message.ts         # 主动发送消息与本地文件
│   │   ├── full-text.ts            # 超长正文的 Markdown 附件与预览
│   │   ├── host-state-store.ts     # node:sqlite 3 表事务存储
│   │   └── workspace-resolver.ts   # 纯函数作用域目录映射与单行白名单校验
│   └── index.ts
├── tests/
│   ├── fakes/
│   │   ├── in-memory-server-adapter.ts
│   │   └── scripted-oar.ts         # 真实 OAR 适配器与 scriptedRuntime
│   └── host-runtime.e2e.test.ts    # 4 条核心主路径端到端测试
├── .github/workflows/test.yml
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.json
```

## 配置与环境变量

严格遵循 **1 个 `$AICHAT_HOME` = 1 台 Host**（默认 `~/.aichat`）。

配置文件位于 `$AICHAT_HOME/host.json`：

```json
{
  "serverUrl": "https://aichat.example.com",
  "hostId": "h_01J...",
  "hostSecret": "hs_...",
  "extraRuntimes": [],
  "maxConcurrentRuns": 4,
  "maxRoomQueueDepth": 10,
  "turnTimeoutMs": 900000,
  "sessionIdleTtlMs": 900000,
  "maxCachedSessions": 16
}
```

支持同名环境变量覆盖（优先级高于 `host.json`，便于 Docker / 沙箱非交互式启动；示例见 [.env.example](.env.example)）：

- `AICHAT_HOME`
- `AICHAT_SERVER_URL`
- `AICHAT_HOST_ID`
- `AICHAT_HOST_SECRET`

以下可选配置取整数，环境变量优先于 `host.json`。

| 配置 | 环境变量 | 默认值 | 范围与作用 |
| --- | --- | --- | --- |
| `maxConcurrentRuns` | `AICHAT_MAX_CONCURRENT_RUNS` | 4 | 至少 1，限制本机 Host 同时运行的任务数 |
| `maxRoomQueueDepth` | `AICHAT_MAX_ROOM_QUEUE_DEPTH` | 10 | 至少 1，按 Bot 和房间独立计数，包含正在执行的任务 |
| `turnTimeoutMs` | `AICHAT_TURN_TIMEOUT_MS` | 900000 | 5000 至 2147483647 毫秒，仅计入 `executeTurn()`，不含排队和上下文准备 |
| `sessionIdleTtlMs` | `AICHAT_SESSION_IDLE_TTL_MS` | 900000 | 0 至 2147483647 毫秒，0 关闭空闲超时回收 |
| `maxCachedSessions` | `AICHAT_MAX_CACHED_SESSIONS` | 16 | 正整数。超限时优先释放最久未用的空闲会话和 MCP 桥，在途会话可暂时超限 |

回收只关闭内存中的 OAR 会话和 MCP 桥。SQLite 中的会话 ID、上下文水位和磁盘工作区保留，下轮自动恢复。

队列已满时 Host 直接上报 `HOST_QUEUE_FULL`。单轮超时会中止执行并上报 `RUN_TIMEOUT`。两者均不推进会话水位。

`extraRuntimes` 可配置第三方标准 `@botiverse/oar` `Runtime` ESM 包名或模块路径，启动时通过 `createRuntimeRegistry([...defaultRuntimes.list(), ...loadedExtraRuntimes])` 自动注册。

## Bot 工具

`start` 为支持 HTTP MCP 且接受服务器配置和凭证的 OAR 运行时自动启用八个工具。其他运行时保留被动回复。每个 Bot 和房间工作区复用独立的本机 MCP 服务，仅在执行对话时接受调用。

- 用 `aichat_get_context` 查看自身资料与当前触发信息。
- 用 `aichat_search_users`、`aichat_list_friends`、`aichat_list_rooms`、`aichat_get_room_members` 查询可见用户和房间。
- 用 `aichat_get_messages` 翻页或按消息 ID 查询。ID、序号和游标均为字符串。
- 将历史消息的 `attachmentId` 和可选的 `fileName` 传给 `aichat_download_attachment`。每次下载都由服务端重新鉴权，成功后直接写入当前工作区的 `.aichat-downloads/`，同名文件会被覆盖。文件保留在本地，请按需清理。
- 用 `aichat_send_message` 发送正文或文件。默认发往当前房间，也可指定 `roomId` 或好友 `peerUserId`，两者互斥。用 `inReplyTo` 引用消息，群聊可用 `mentions` 指定账号 ID。仅当需要其他 Bot 协作时，在群内显式传入目标 Bot ID。每轮对同一 Bot 最多 @ 一次，不可 @ 自己。返回的 `triggeredBots` 是入队时的状态快照，无目标时为空数组。
- `files` 接受当前工作区内的相对或绝对路径，每条最多 5 个普通文件，每个 1 B 至 50 MiB。超过内联阈值的正文会转为 Markdown 全文附件。已有 5 个附件时，正文按 UTF-8 计最多可内联 262144 字节。

普通回复不会自动 @ 发起方，也不会触发任何 Bot。若已通过工具完成回复，最终文本留空或仅输出 `NO_REPLY`，Host 会静音完结本轮并推进会话水位。

## CLI 命令

仅保留 2 条命令（无交互式 `init` 向导）：

```bash
# 启动 Host 主进程，接入 /ws/host 并异步上报本机框架快照
pnpm start
# 或构建后直接运行：
node dist/cli/main.js start

# 只读体检：Node 版本、配置完整性、OAR 框架探测与服务端 /health/live 连通性
pnpm doctor
# 或：
node dist/cli/main.js doctor
```

## 开发与验证

需要 Node.js 24（`>=24.0.0`，内置 `node:sqlite`）与 `pnpm@11.9.0`。

```bash
# 1. 冻结安装
pnpm install --frozen-lockfile

# 2. 构建与类型检查
pnpm build
pnpm lint

# 3. 运行全量测试（含本机 MCP 和 HTTP 回环测试）
pnpm test:run
```
