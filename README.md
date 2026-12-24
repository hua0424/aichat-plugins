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
│   │   ├── http-ws-server-adapter.ts
│   │   └── oar-runtime-adapter.ts
│   ├── core/                       # 3 个内部核心深度模块
│   │   ├── host-runtime.ts         # 1 Host -> N Bots 调度、交接防重、心跳与 HTTP Outbox
│   │   ├── host-state-store.ts     # node:sqlite 3 表事务存储
│   │   └── workspace-resolver.ts   # 纯函数作用域目录映射与单行白名单校验
│   └── index.ts
├── tests/
│   ├── fakes/
│   │   ├── in-memory-server-adapter.ts
│   │   └── fake-runtime-adapter.ts # 基于 @botiverse/oar/testing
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
  "extraRuntimes": []
}
```

支持同名环境变量覆盖（优先级高于 `host.json`，便于 Docker / 沙箱非交互式启动；示例见 [.env.example](.env.example)）：

- `AICHAT_HOME`
- `AICHAT_SERVER_URL`
- `AICHAT_HOST_ID`
- `AICHAT_HOST_SECRET`

`extraRuntimes` 可配置第三方标准 `@botiverse/oar` `Runtime` ESM 包名或模块路径，启动时通过 `createRuntimeRegistry([...defaultRuntimes.list(), ...loadedExtraRuntimes])` 自动注册。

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

# 3. 运行 4 条核心主路径端到端测试
pnpm test:run
```
