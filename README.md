# aichat-plugins

AIClaw Host、Host Adapter SDK 与示例适配器的 pnpm monorepo，基于 `/api/v2` 与 `/ws/plugin`（`v:2`）对接 HuLa-Server V2。

## V2 文档入口

- Server V2 详设：[V2 详设](docs/aiclaw-server-v2-design.md)、[交接和决策](docs/aiclaw-server-v2-handoff.md)、[契约验收规格](docs/aiclaw-server-v2-verification.md)、[V2 正反样例](tests/fixtures/aiclaw-server-v2-examples.json)、[私聊基础协议回放与差异](docs/aiclaw-private-contract.md)。
- 适配器 SPI：[Host agent 适配器详设](docs/aiclaw-host-adapter-design.md)、[第三方 SDK 作者指南](docs/aiclaw-host-adapter-quickstart.md)、[独立包和兼容性验收](docs/aiclaw-host-sdk-acceptance.md)。
- 在用回环 Mock 协议与验收：
  - [Markdown 结果附件 v1](docs/aiclaw-mock-markdown-result-v1.md)（[INLINE 验收](docs/aiclaw-host-inline-acceptance.md)、[完整 Markdown 验收](docs/aiclaw-host-markdown-acceptance.md)）
  - [增量预览 v1](docs/aiclaw-mock-run-preview-v1.md)（[增量验收](docs/aiclaw-host-preview-acceptance.md)）
  - [业务问答 v1](docs/aiclaw-mock-questions-v1.md)（[问答验收](docs/aiclaw-host-questions-acceptance.md)）
  - [发起人取消 v1](docs/aiclaw-mock-run-cancel-v1.md)（[恢复与取消验收](docs/aiclaw-host-recovery-acceptance.md)）
  - [回环管理 v1](docs/aiclaw-mock-management-v1.md)（[管理与历史验收](docs/aiclaw-host-management-acceptance.md)）
  - [回环频道 v1](docs/aiclaw-mock-channels-v1.md)（[频道验收](docs/aiclaw-host-channels-acceptance.md)）
  - [群准入 v1](docs/aiclaw-mock-groups-v1.md)（[群权限验收](docs/aiclaw-host-groups-acceptance.md)）
  - [图片 v1](docs/aiclaw-mock-images-v1.md)（[图片验收](docs/aiclaw-host-images-acceptance.md)）
  - [主动社交 v1](docs/aiclaw-mock-social-v1.md)（[社交验收](docs/aiclaw-host-social-acceptance.md)）
  - [原生安装与发布预演](docs/aiclaw-host-platform-acceptance.md)、[长任务回环验证](docs/aiclaw-host-long-run.md)、[Linux Agent 无密钥接入验证](docs/aiclaw-host-agent-acceptance.md)

## Monorepo 结构

```text
aichat-plugins/
├── packages/
│   ├── aiclaw-host/           # @aiclaw/host — AIClaw V2 Host CLI、执行状态机、OAR 0.147.0 包装器、compat/native 打包与回环 mock 测试
│   ├── host-adapter-sdk/      # @aiclaw/host-adapter-sdk — 独立本机 SPI 类型包（spiVersion = 1）
│   └── host-echo/             # @example/aiclaw-echo — 零 OAR 依赖直连适配器示例
├── docs/                      # V2 设计、契约规范与验收记录
├── scripts/                   # 9 个在用回环 mock 协议离线校验器
├── tests/
│   └── fixtures/              # V2 与 9 套在用回环 mock 协议正反 JSON 样例
├── .github/workflows/test.yml # CI（Node 24 + pnpm 11.9.0）
├── pnpm-workspace.yaml
├── tsconfig.json
└── package.json
```

## 开发与验证

需要 Node.js 24（基线 `v24.14.0`）、`pnpm@11.9.0` 与 Python 3。

```bash
# 1. 冻结安装
pnpm install --frozen-lockfile

# 2. 构建与类型检查
pnpm build
pnpm lint

# 3. 本地开发启动（构建依赖链并启动 aiclaw-host start）
pnpm dev

# 4. 运行测试与在用 mock 协议校验
pnpm test:run
pnpm run validate:mock

# 5. Host CLI 子命令
node packages/aiclaw-host/dist/cli.js discover
node packages/aiclaw-host/dist/cli.js configure --adapter <adapterId>
node packages/aiclaw-host/dist/cli.js doctor
node packages/aiclaw-host/dist/cli.js start
node packages/aiclaw-host/dist/cli.js serve
node packages/aiclaw-host/dist/cli.js reconcile --run <runId>

# 6. Linux 完整干净归档验证（含 SDK 外部兼容性与原生打包消费）
bash packages/aiclaw-host/native/linux-suite.sh
```

常用回环示例（构建后运行）：`node packages/aiclaw-host/examples/channels.mjs`、`groups.mjs`、`images.mjs`、`social.mjs`、`management.mjs`、`run-cancel.mjs`。

## 历史说明

V1 旧包（`@aichat/node`、`aichat-claw`）、`dsh-driver` 文档、`0.3.5` 历史稿及 `/v1` 契约校验器和原 `#552` 历史 Issue 草稿（`aiclaw-real-plugin-issue-draft.md`，有效完成门槛已归并至 `docs/aiclaw-server-v2-verification.md`）已于 `#584` 清理，如需查阅请访问 Git 历史提交 `a4b6784e`。
