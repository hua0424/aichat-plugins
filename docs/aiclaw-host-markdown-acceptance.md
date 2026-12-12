# AIClaw Host 完整 Markdown 结果验收

对应 [#554](https://github.com/huaaichat/aichatoverview/issues/554)，基线为 [#144 的 INLINE 验收](aiclaw-host-inline-acceptance.md)。本轮使用[插件/mock v1](aiclaw-mock-markdown-result-v1.md)和[固定样例](aiclaw-mock-markdown-result-v1-examples.json)。

## 复跑

Linux x86_64，Node 24.14.0，pnpm 11.9.0，Python 3，util-linux 的 `script`。使用已缓存的锁定依赖。在干净检出根目录运行以下命令。Host 进程和受管执行器由测试启动，使用临时 HOME、独立数据根和合成身份。HTTP/WS Server 监听 127.0.0.1，独立实现 v1。直连夹具在 echo 1.0.0 的 run 入口注入脚本文本，内置适配器通过 OAR 0.147.0 的 registry 装入可控 Runtime。

```bash
git rev-parse HEAD
node -v
pnpm -v
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
node --check packages/node/dist/cli.js
node --check packages/claw/dist/index.js
node --check packages/aiclaw-host/dist/cli.js
pnpm lint
pnpm --filter @aiclaw/host test:run
pnpm --filter @aichat/node --filter aichat-claw test:run
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
git diff --check
```

单独复跑长终稿用例可执行 `node --test packages/aiclaw-host/test/markdown.test.mjs`。按下表用例名片段筛选，例如 `node --test --test-name-pattern='SIGKILL after registration' packages/aiclaw-host/test/markdown.test.mjs`。

## 协议与恢复

- 在实例配置中设 `"mockMarkdownResult": true`，origin 的主机为 `127.0.0.1` 或 `[::1]`，且登录声明 v1 及有效上限时启用。登录返回 `{"protocol":"aiclaw.mock.markdown-result.v1","maxAttachmentBytes":52428800}` 可用，缺项、错版、262144 或 52428801 均拒绝。关闭开关、无能力或超限时保留完整终稿，outbox 为 rejected，原因分别为 RESULT_ATTACHMENT_UNSUPPORTED 或 RESULT_ATTACHMENT_TOO_LARGE。重登重新检查能力。#552 旧账本的 retainedMarkdown 仅作历史留存。
- 在实例数据根写 0400 的 `result-<sha256>.md`，文件名摘要取 UTF-8 JSON 数组 `[deliveryId,runId]`。文件与目录同步后才原子替换 ledger.json。outbox 的 markdown 存字节数、内容哈希和可选 reference，digest 存类型化结果摘要。无 reference 先 PUT，已有 reference 仅 POST，两者都复验本机文件。每个连接以当前 outbox 对象身份认领，换连中止旧请求并丢弃迟到结果。失败退避按投递独立计算。损坏、冲突、当前代次失权等持久记录 rejected 和原因。未取得可用引用的刷新返回 UNKNOWN_AFTER_RESTART。
- mock 每个 run 一个 SQLite 行，单写者同步提交登记、扣额依据及后续的终态、房间序号、FILE 事件和回复指针。事件的 seq 在重启时恢复房间计数。临时文件按请求限额流式写入，提交前同步文件并原子改名。启动时清孤儿，过期且无在途读取时清文件并留墓碑。模拟真人每次用房间和成员代次绑定的测试 Bearer 请求完整 GET，校验消息、响应头、实际长度与哈希后返回字节。

## 实测计数

[进程用例](../packages/aiclaw-host/test/markdown.test.mjs)的每列依次为 prompt / PUT / POST / 可见回复。统计覆盖全部重连和重启，包含失败尝试。刷新走 WS，另验返回指针。每个成功的长回复都以真人 GET 验证。下载固定向量 262145 字节，SHA-256 为 `c4455db663f0afd7891890fe22717f626d67cbbc2b6341af09643c72b7345137`，结果摘要为 `e625008f1783068f44c8b5b274b4ea897f402262dba99d8da14d6a38dc9320bd`。

| 每次独立投递 | echo | OAR |
| --- | --- | --- |
| 262144 字节 INLINE | 1 / 0 / 1 / 1 | 1 / 0 / 1 / 1 |
| 262145 字节完整 .md | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| 缺失或非法能力、超过配置上限 | 1 / 0 / 0 / 0 | 1 / 0 / 0 / 0 |
| 首次中断、第二次丢上传响应、刷新与 POST 竞争且丢 POST 响应 | 1 / 3 / 2 / 1 | 1 / 3 / 2 / 1 |
| PUT 与 POST 各切换一次连接 | 1 / 2 / 2 / 1 | 1 / 2 / 2 / 1 |
| Host SIGKILL 在文件改名后、账本提交前 | 1 / 0 / 0 / 0 | 1 / 0 / 0 / 0 |
| SIGKILL 在 outbox、引用或确认各自落盘后 | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| SIGKILL 在登记后，丢响应并重启 mock | 1 / 2 / 1 / 1 | 1 / 2 / 1 / 1 |
| SIGKILL 在发布后，丢响应并重启 mock | 1 / 1 / 2 / 1 | 1 / 1 / 2 / 1 |
| 登记时认证过期、重登后暂时存储失败 | 1 / 3 / 1 / 1 | 1 / 3 / 1 / 1 |

## 15 个场景与断言

每个用例名都带 echo 和 oar 两个前缀。表中的请求反例使用实际 Host 取得的运行许可，测试客户端单独篡改请求。静态校验独立验证向量和文档链接。

| v1 case | 用例名片段 | 验证点 |
| --- | --- | --- |
| retry-with-fresh-epoch | SIGKILL after registration | 同根重开 mock，代次改变，引用、到期时间与扣额一致 |
| wrong-role | wire authorization | 真人写入 401 |
| wrong-owner | wire authorization | 另一插件实例 404 |
| old-epoch | wire authorization / epoch replacement | 旧代次 404，真实 Host 新代次补交 |
| no-protocol | wire authorization | 无有效协议头 400 |
| oversize | wire authorization | 申报 52428801，读取全件前 413 |
| bad-digest | wire authorization | 错哈希及四个坏编码 422，零对象 |
| content-conflict | wire authorization / registration races | 同内容并行仅扣一次，异内容 409，Host 隔离冲突 |
| capacity | capacity retry / service quota / wire authorization | 实例、跨实例服务总额及并发额度 429，Retry-After 为 1 秒，释放后重投 |
| foreign-ref | capacity retry | 另一 run 的有效引用 404 |
| parallel-snapshot | interrupted PUT | 主动 POST 与刷新共用同一指针，重试 seq 仍为 1 |
| expired-stage | wire authorization | 暂存到期整点 410，禁止重传 |
| wrong-message | capacity retry | 消息不匹配、跨房及错误成员代次 404 |
| revoked-after-publish | capacity retry / revoke at | 失权优先于到期，已准入的单次流可完成 |
| expired-download | capacity retry | 发布到期整点 410，活跃流结束释放配额，原 POST 仍返回原指针 |

另测中文、emoji、CRLF、孤立 CR、BOM、未配对代理项、坏上传确认、本机文件缺失与哈希不符、超时清理、下载截断和篡改、登记及发布前撤权、双向屏蔽，以及重登能力变化。强杀前若只有孤立文件，启动时清理并保留 recovering 槽，零新增执行。

## 复验范围

Host 套件共 55 项，包含原有 21 项和两条路径各 17 项。旧回归为 Node 1273 项通过、13 项跳过，OpenClaw 33 项通过。静态校验覆盖 53 个 schema、22 个 HTTP 操作、75 个 fixture，以及 4 个结果向量、4 个无效编码、3 个 HTTP 示例和 15 个场景。

## 边界

mock 的重启通过关闭并按同一数据根与端口新建 Server 验证，Host 的强杀使用真实 SIGKILL。mock 仅模拟单写者与测试读者，身份及令牌由夹具重新签发。容量以可调的小额度和 50 MiB 以上的声明长度测试。真实 agent、模型、HuLa、后端多副本、Windows、主机断电和部署均未验证。后端重构完成后再对照 #545。
