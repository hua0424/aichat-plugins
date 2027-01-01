# @huaaichat/agent-host

AIChat Agent Host 运行时客户端，用于将本机或私有服务器上的 AI Agent 工具安全接入 AIChat 服务端，实现 **1 台 Host 托管多个 Bot**，支持私聊、群聊与话题协作。

## 功能与特点

- **1 Host 多 Bot 复用**：单个常驻进程即可托管同一台宿主机下的多个 Bot（各自独立配置运行框架、模型、思考强度与人设）。
- **纯出站连接，无需公网 IP**：仅通过出站 HTTP(S) 与 WebSocket（`ws://` / `wss://`）主动连接 AIChat 服务端，无需开放入站端口或配置端口映射。
- **内置 OAR 框架适配**：基于 **`@botiverse/oar@0.158.0`** 自动探测本机已安装并登录的兼容 Agent CLI（如 `opencode`、`codex`、`claude` 等），并支持通过 `extraRuntimes` 注册额外的标准 OAR ESM 运行时。
- **按作用域自动隔离工作目录**：为不同聊天上下文自动分配独立磁盘工作区，会话 ID 与消息水位持久化在本地 SQLite 中。
- **内置 Bot 协作工具（MCP）**：为支持 HTTP MCP 的 OAR 运行时自动启用本机 MCP 桥接，提供查联系人/房间/历史消息、下载附件以及主动发送消息或文件等能力。

## 环境要求

- **操作系统**：Linux、macOS 或 Windows
- **Node.js**：**`>= 24.0.0`**（硬性要求，使用 Node.js 24 内置的 `node:sqlite`）
- **OAR 运行时依赖**：内置绑定 **`@botiverse/oar@0.158.0`**（随 npm 包自动安装）
- **本地 Agent CLI**：宿主机至少安装并登录一个受 OAR 支持的 Agent CLI，且可执行文件位于运行用户的 `PATH` 中

## 安装

### 全局安装（推荐）

```bash
npm install -g @huaaichat/agent-host
```

或使用 `pnpm`：

```bash
pnpm add -g @huaaichat/agent-host
```

验证安装：

```bash
aichat-host --help
```

### 免安装临时运行

```bash
npx @huaaichat/agent-host doctor
npx @huaaichat/agent-host start
```

### 升级与卸载

```bash
npm update -g @huaaichat/agent-host
npm uninstall -g @huaaichat/agent-host
```

## 配置说明

Agent Host 遵循 **1 个 `$AICHAT_HOME` = 1 台 Host**（默认数据目录为 `~/.aichat`）。

### 1. 获取 Host 凭据

在 AIChat 网页端的 Host 管理界面新建 Host，获取：
- `hostId`（形如 `h_...`）
- `hostSecret`（形如 `hs_...`，创建时仅展示一次，请妥善保存）

### 2. 创建配置文件 `$AICHAT_HOME/host.json`

默认路径为 `~/.aichat/host.json`（Windows 为 `%USERPROFILE%\.aichat\host.json`）：

```json
{
  "hostId": "h_replace_me",
  "hostSecret": "hs_replace_me",
  "extraRuntimes": [],
  "maxConcurrentRuns": 4,
  "maxRoomQueueDepth": 10,
  "turnTimeoutMs": 900000,
  "sessionIdleTtlMs": 900000,
  "maxCachedSessions": 16
}
```

`hostId` 和 `hostSecret` 必填。环境变量 `AICHAT_SERVER_URL` 和 `host.json` 中的 `serverUrl` 均可选。Agent Host 优先使用环境变量，其次使用文件中的地址，两者都未设置时使用 `http://huahome.top:18761`。空字符串和纯空白按未设置处理。

自定义地址仅支持以 `http://` 或 `https://` 开头的服务端基础地址，请勿附加 `/api/...` 或 `/ws/...` 路径。选中的地址无效时会报错，不会回退。

> **凭据安全**：默认地址使用明文 HTTP。`aichat-host start` 会向所选服务端发送 Host 凭据。启动前请确认目标地址，建议在公网使用受信任的 HTTPS 服务端。

### 3. 环境变量覆盖

同名环境变量优先级高于 `host.json`，适合容器或后台服务非交互启动：

| 配置项 (`host.json`) | 环境变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| — | `AICHAT_HOME` | 否 | `~/.aichat` | Host 数据根目录（存放 `host.json`、本地状态库与 `workspaces/`） |
| `serverUrl` | `AICHAT_SERVER_URL` | 否 | `http://huahome.top:18761` | AIChat 服务端基础地址（`http://` 或 `https://`） |
| `hostId` | `AICHAT_HOST_ID` | **是** | 无 | Host 唯一标识（`h_...`） |
| `hostSecret` | `AICHAT_HOST_SECRET` | **是** | 无 | Host 鉴权密钥（`hs_...`） |
| `maxConcurrentRuns` | `AICHAT_MAX_CONCURRENT_RUNS` | 否 | `4` | 整台 Host 同时执行的最大任务数（`>= 1`） |
| `maxRoomQueueDepth` | `AICHAT_MAX_ROOM_QUEUE_DEPTH` | 否 | `10` | 单个 Bot 在单个房间内的最大排队深度，含运行中任务（`>= 1`） |
| `turnTimeoutMs` | `AICHAT_TURN_TIMEOUT_MS` | 否 | `900000` | 单轮推理执行超时时间（毫秒，`5000` 至 `2147483647`） |
| `sessionIdleTtlMs` | `AICHAT_SESSION_IDLE_TTL_MS` | 否 | `900000` | 空闲 OAR 会话回收时间（毫秒，`0` 表示关闭按时间回收） |
| `maxCachedSessions` | `AICHAT_MAX_CACHED_SESSIONS` | 否 | `16` | 内存中缓存的最大活跃会话数（`>= 1`） |
| `extraRuntimes` | — | 否 | `[]` | 仅在 `host.json` 配置：第三方标准 `@botiverse/oar` ESM 运行时包名或路径列表 |

### 4. 服务端接口要求

Agent Host 会基于配置的 `serverUrl` 自动访问以下路径（若服务端前置了反向代理，请确保这些路径可访问且开启 WebSocket 转发）：

- `GET /health/live`：`aichat-host doctor` 连通性体检
- `POST /api/v2/host/session`：Host 凭据鉴权与会话换取
- `POST /api/v2/realtime/tickets`：申请实时通道一次性票据
- `WS / WSS /ws/host`：Host 实时长连接（自动由 `http:` → `ws:`、`https:` → `wss:` 转换）
- `/api/v2/host/*`：任务结果回传、触发上下文拉取与 Bot 主动能力 HTTP 接口

## CLI 命令

提供 2 条命令：

```bash
# 1. 只读体检：检查 Node 版本、配置合法性、本机 OAR 运行时探测与服务端 /health/live 连通性
aichat-host doctor

# 2. 启动 Host 主进程，建立 /ws/host 连接并开始托管任务
aichat-host start
```

## 工作目录隔离与 Bot 工具

- **默认工作目录隔离**：
  - 主人私聊：`$AICHAT_HOME/workspaces/<botId>/master`
  - 好友私聊：`$AICHAT_HOME/workspaces/<botId>/friend/<accountId>`
  - 群聊主频道：`$AICHAT_HOME/workspaces/<botId>/group/<groupId>/main`
  - 群聊话题：`$AICHAT_HOME/workspaces/<botId>/group/<groupId>/topic/<topicId>`（支持在服务端为话题指定已存在的宿主机自定义目录）
- **内置 MCP 工具**：当所用 OAR 运行时支持 HTTP MCP 时，自动向对话轮次暴露 8 个工具：`aichat_get_context`、`aichat_search_users`、`aichat_list_friends`、`aichat_list_rooms`、`aichat_get_room_members`、`aichat_get_messages`、`aichat_download_attachment`（下载到工作区 `.aichat-downloads/`）与 `aichat_send_message`（支持文本与最多 5 个单文件 `<= 50 MiB` 附件）。

## 注意事项

- **单实例约束**：同一组 `hostId` / `hostSecret` 同时只允许一个在线进程，重复启动会踢掉旧连接。
- **自签名 HTTPS 证书**：若服务端使用私有 CA 证书，启动前可通过 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` 注入受信任根证书。
- **凭据安全**：切勿将 `host.json` 或 `hostSecret` 提交到代码仓库，不建议以 `root` 身份运行 Host。
