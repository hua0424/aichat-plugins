# AIClaw 主机、实例与历史离线验收

[#557](https://github.com/huaaichat/aichatoverview/issues/557) 基于 #147 合并点 `6ee96b97666e1815fc59885f1b843243a47c32fa`。[回环管理 v1](aiclaw-mock-management-v1.md) 描述权限、配置、协商和分页。[独立校验样例](aiclaw-mock-management-v1-examples.json)覆盖策略、资源和历史页。执行器使用 OAR 0.147.0 可控 Runtime 及独立直连测试包。

## 快速示例

Linux x86_64，Node 24.14.0，pnpm 11.9.0，Python 3 和 util-linux 的 script。本机已缓存锁定依赖。从干净检出根目录运行。

```bash
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
node packages/aiclaw-host/examples/management.mjs
```

[示例](../packages/aiclaw-host/examples/management.mjs)启动独立实现的 HTTP/WS mock，分配随机回环端口和临时数据根，另起 CLI `serve` 及受管执行器进程。主人在 Server 侧发出绑定和创建请求。first 使用直连，改名为 Desk，更新人设后运行并轮换凭据。second 通过 OAR 在同一会话发布 INLINE 与 262145 字节的 Markdown。示例输出两实例在线状态及两条 COMPLETED，末页 nextCursor 为 null，退出清理临时目录。

本地配置可参见示例的 settings。mockHost.catalogs 分别为 first、second 声明运行时、模型和目录别名，启用包和版本由 enabledAdapters 提供。示例保留一份本机 aiclawV2 探测配置，供 configure 选择框架默认。主机收到的实例策略通过原 Host 校验、profile 版本下限、投递、许可、会话锁、受管进程和 outbox 发布。资源按会话首次使用冻结。操作名、路径和身份见[协议表](aiclaw-mock-management-v1.md#管理和选择)。

## 全量复跑

完成快速示例的安装与构建后逐条运行。单跑新增用例使用 `node --test packages/aiclaw-host/test/management.test.mjs`。

```bash
git rev-parse HEAD
node -v
pnpm -v
pnpm lint
node --check packages/node/dist/cli.js
node --check packages/claw/dist/index.js
node --check packages/aiclaw-host/dist/cli.js
node --check packages/aiclaw-host/examples/preview-client.mjs
node --check packages/aiclaw-host/examples/question-client.mjs
node --check packages/aiclaw-host/examples/management.mjs
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
node docs/validate-aiclaw-mock-run-preview.mjs
node docs/validate-aiclaw-mock-questions.mjs
node docs/validate-aiclaw-mock-management.mjs
git diff --check 6ee96b97666e1815fc59885f1b843243a47c32fa HEAD
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
pnpm --filter @aichat/node test:run
pnpm --filter aichat-claw test:run
```

## 实测结果

代码提交 `d5678e62a65abb951e0d954e5ceff1fa0b4849fe`，后续仅补充本页和协议说明。干净检出离线构建、lint、三个 CLI/包入口、三个示例语法检查、五套协议校验和 git diff --check 均通过。Host 原 101 项与新增 9 项共 110 项通过，旧 Node 1273 项通过、13 项跳过，OpenClaw 33 项通过。Host 串行运行 351 秒。管理协议校验含 3 组策略、11 组资源选择、7 组历史页。

## 进程观测

[九项新增测试](../packages/aiclaw-host/test/management.test.mjs)用真实回环 HTTP、WS、Linux 子进程和本地持久账本。mock 中的故障开关可截停返回、改变代次及模拟异常响应。

| 用例名片段 | 证据 |
| --- | --- |
| owner binding | 重登后旧 Bearer 仍能读取 profile。轮换后旧密钥登录与旧 Bearer 各得 401，未消费票返回 WS_AUTH_FAILED。另一实例连接保持在线。重复命令沿用原回执，冲突 409。停止后历史 503。Host 和 mock 同根重开后启用原实例，沿用原会话 resume。 |
| both ends | 六组越界选择在 HTTP 被拒，直接伪造投递也零授权。放行的模型和目录实际写入会话锁，换资源失败。题卡等待时停止和轮换均为 409，管理命令代答或取消为 400，主人 Bearer 代答 401，发起人提交 202。 |
| real TTY | 两候选共用 fixture 框架，非交互零选择，另一框架可执行。伪终端真实选择直连并重启。改默认到 OAR 后显式直连优先。移走直连包，旧会话失败且 OAR 调用数无增量。恢复安装后以 resume 打开。 |
| owner HTTP history | 两条同会话回复各占一页，确认后均为 COMPLETED。重启两端后原游标有效，查询零新增 prompt。伪造位置、跨类型或跨实例游标为 400，跨实例会话与普通用户为 404。 |
| pending | 挂起 Markdown POST 显示 PENDING_PUBLICATION，撤权拒绝、超上限本地留存和 INLINE 失败均为 PUBLISH_FAILED。 |
| history rejects | 篡改请求 ID、类型、连接、实例、run、字段、状态或长度，HTTP 拒绝为 502。缩短时限后无回复为 504。在途主人撤权为 404，断连或实例停用为 503。 |
| managed login | 错版登录零 WS 认证，缺少协商标记的投递零 ACK。 |
| executor environment | 在 Host 进程截获实际启动环境与发送的 IPC，逐一比对合成主机密钥、实例密钥、Bearer、票及环境哨兵。4 次启动、2 次探测与 2 次 GO 均无命中。审计只落计数和命中标记。 |
| Host shrinks | 用一条真实锁构造 100 条不同引用，真实 HTTP/WS 翻页，每帧至多 4096 字节，有序无重漏。 |

## 验收范围

单机单写者，模拟一台主机、一个主人及普通用户。mock 在测试客户端进程内独立实现服务端，重启复用原端口及 SQLite。Host 和执行器使用真实独立进程。主机在线过期通过 mock 注入时钟验证。凭据仅为测试用途。受信任的同 UID 执行器具备本机文件权限，取证范围限于传参、环境、日志和历史投影。若未终结运行缺少停止证明，管理操作保留忙态。本轮未覆盖真实 Agent、模型、Server、跨端 UI、多副本、Windows、断电与部署。频道重置和群准入分别见 #558、#559。
