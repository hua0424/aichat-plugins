# aichat-plugins

HuLa-Server 与 AI 助手（openclaw 等）的通讯桥接服务。

## AIClaw Server V2 对接

从 [V2 详设](docs/aiclaw-server-v2-design.md) 开始，配套 [交接和决策](docs/aiclaw-server-v2-handoff.md)、[契约验收规格](docs/aiclaw-server-v2-verification.md) 和 [V2 正反样例](docs/aiclaw-server-v2-examples.json)。[0.3.5 历史稿](docs/aiclaw-host-v1-design.md) 及其 `/v1` 契约校验器只用于历史复核。

本轮 Server 对接使用独立回环 mock。[Markdown 结果附件 v1](docs/aiclaw-mock-markdown-result-v1.md)给出插件侧工作协议及离线校验；[Host INLINE 验收](docs/aiclaw-host-inline-acceptance.md)与[完整 Markdown 结果验收](docs/aiclaw-host-markdown-acceptance.md)记录了双适配器进程测试、恢复和授权下载。真实后端映射与上线验收安排在重构完成后。

私聊主入口、群频道与空闲重置见[回环频道协议](docs/aiclaw-mock-channels-v1.md)和[双路径进程验收](docs/aiclaw-host-channels-acceptance.md)。离线构建后运行 `node packages/aiclaw-host/examples/channels.mjs` 可查看成员共享上下文、等待作答和换代。

[群准入 v1](docs/aiclaw-mock-groups-v1.md)默认仅允许私聊。运行 `node packages/aiclaw-host/examples/groups.mjs` 可查看开关、主人预设、邀请入群、显式点名与退群撤权。[群权限进程验收](docs/aiclaw-host-groups-acceptance.md)列出双路径计数和复跑命令。

[图片 v1](docs/aiclaw-mock-images-v1.md)覆盖授权图文输入、临时文件流式落盘和单图终稿。运行 `node packages/aiclaw-host/examples/images.mjs` 查看两条适配器路径。[图片进程验收](docs/aiclaw-host-images-acceptance.md)记录边界、重试、内存测量和复跑命令。

[主动社交 v1](docs/aiclaw-mock-social-v1.md)覆盖好友、可见频道和定向消息。运行 `node packages/aiclaw-host/examples/social.mjs` 可观察文字与图片的逐跳唤醒。[社交进程验收](docs/aiclaw-host-social-acceptance.md)列出双路径计数、撤权与重启证据。

本机执行与第三方框架接入见 [Host agent 适配器详设](docs/aiclaw-host-adapter-design.md)、[第三方 SDK 作者指南](docs/aiclaw-host-adapter-quickstart.md)、[独立包和兼容性验收](docs/aiclaw-host-sdk-acceptance.md) 和 [真实插件 Issue 草稿](docs/aiclaw-real-plugin-issue-draft.md)。

## 架构

```
用户 ←WS→ HuLa-Server ←WS→ aichat-node ←WS RPC→ openclaw gateway
                                                      ↑
                                              aichat-claw (Plugin)
                                              ├── HuLa Channel
                                              └── Agent Tools
```

### 双层设计

- **aichat-node** (`packages/node`)：统一桥接层，连接 HuLa-Server WS 与 openclaw gateway WS RPC
- **aichat-claw** (`packages/claw`)：openclaw 原生 Plugin，注册 HuLa Channel 和 Agent Tools

## Monorepo 结构

```
aichat-plugins/
├── packages/
│   ├── node/                  # @aichat/node — WS 桥接层
│   │   └── src/
│   │       ├── cli.ts         # CLI 入口
│   │       ├── config.ts      # 配置管理
│   │       ├── server/
│   │       │   └── hula-ws.ts # HuLa-Server WS 客户端
│   │       ├── stream/
│   │       │   └── protocol.ts# HuLa 消息协议
│   │       ├── claw/
│   │       │   ├── interface.ts # ClawAdapter 接口
│   │       │   └── openclaw.ts  # openclaw WS RPC 适配器
│   │       ├── handler/
│   │       │   └── message.ts # 消息处理（防抖+流式）
│   │       ├── auth/
│   │       │   └── machine.ts # 机器码管理
│   │       ├── commands/
│   │       │   ├── activate.ts
│   │       │   └── start.ts
│   │       └── utils/
│   │           └── debounce.ts
│   └── claw/                  # @aichat/claw — openclaw Plugin
│       ├── openclaw.plugin.json
│       └── src/
│           ├── index.ts       # Plugin 入口
│           ├── types.ts       # SDK 类型定义
│           └── channel/
│               ├── index.ts   # HuLa Channel 定义
│               ├── config.ts  # Channel 配置
│               └── outbound.ts# 出站适配器
├── pnpm-workspace.yaml
├── .npmrc
└── package.json               # workspace root
```

## 开发

```bash
# 1. 安装依赖（在 aichat-plugins-dev 容器内）
pnpm install

# 2. 构建
pnpm build

# 3. 开发模式（热重载 aichat-node）
pnpm dev

# 4. 激活
pnpm -r --filter @aichat/node exec aichat activate --token <token>

# 5. 运行
pnpm -r --filter @aichat/node exec aichat start
```

## 新 agent 接入（#308）

`packages/node/src/agent/events.ts` 定义 `AgentDriver`/`PreparedRun`/`AgentRun`；`descriptor.ts` 的静态 `DRIVER_CONTRACT_VERSION = 1`、能力声明和上下文 transport 与 `commands/start.ts` 的 `descriptors` 装配表是新增类型的入口。原生环境 transport 在 CLI 读取的 `capability/context-descriptors.ts` 一处注册；进程内示例用绑定能力通道，共享 `AICHAT_CONTEXT_KEY` 可走同一通用 CLI。`agent/example-fake.ts` 是**不默认启用**的第五种 adapter 示例；`agent/example-fake.test.ts` 验证收消息、事件、绑定查询、取消声明以及模板由核心准备。将同版本 descriptor 注册在装配表，并在核心能力 registry 注册需要的新查询；不修改通用 CLI 信封、身份路由、handler 的 agent 类型分支或 server 通讯。未知契约版本只隔离相应身份。详细配置、错误、迁移及回退见伞仓 `docs/shared/plugins-driver-development.md`（#308）；运行前按本机实际身份完成激活，上游凭据不写进示例。

旧 CLI 信封和 `OPENCODE_SESSION_ID`、`CODEX_THREAD_ID`、`OPENCLAW_BIND`、`AICHAT_BIND` 环境 transport 仍属于过渡兼容路径；内部 driver bridge 删除不授权删除这些入口。没有实证旧请求退出及过渡发布周期完结前不得移除。driver 不接收 HuLa token/DTO，持久化旧原生历史仍由核心导入，不能用恢复历史数据本身证明上游任务已停止。

## CLI 消息确认（#307）

`aichat send-message --content "hello" --json` 为本次逻辑发送生成一个 requestId；也可显式使用 `--request-id <id>`。`--json` 成功时返回 `requestId` 和合法 `result.msgId`，失败时输出稳定 `code`，`DELIVERY_UNKNOWN` 保留 requestId。默认文本成功输出仍是原 `Message sent: …` 格式。再次确认只能使用**同一 ID、同一内容、同一绑定身份/房间**；修改正文必须发起新逻辑请求，不能把 unknown 当作未落库，也不要在超过 7 天保护窗口后自动重放旧请求（显式 ID 的创建时间由调用者保管）。

node 先请求 server 的 `GET /api/im/chat/msg/receipt-capability`，仅精确确认 `requestId-v1;retention-min=7d` 才在 POST 带 requestId；带可解析近期时间戳的 ID（包括用户显式传入同格式 ID）仅在 7 天窗内最多三次以固定负载自动确认不确定结果；格式并不能证明 ID 来源，因此自定义 ID 的时间戳准确性由调用者负责。无时间戳的自定义 ID 与过期 ID 每次显式调用只发送一次、不自动循环；人工在保护窗外再次发送旧 ID 可能生成新消息，应先人工对账。probe 暂不可用时不发消息（`UPSTREAM_FAILED`、可重试、无写入）。若网关后有多个 IM 实例，必须先证明所有写入目标均已升级且开启同一收据表，再启用此能力；混合版本滚动窗口中 GET 命中新版本不能保证下一次 POST 命中同版本。旧 server 返回 404 或未广告该能力时只有一次旧协议发送：断响应是 unknown，**不能自动重发**。node 进程本地 Promise/结果缓存只减少同进程重复调用；server 的 tenant+actor 收据负责保护窗口内消息持久化去重；通知队列仍可能重复投递，客户端依 msgId 对账、离线以历史查询补偿。WS 写完成不是客户端 ACK，本功能**不承诺网络端到端 exactly-once**。
