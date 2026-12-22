# AIClaw 插件/mock Markdown 结果附件 v1

插件维护此版本，供本轮独立回环 mock 对接和验收。登录、投递、执行许可、输入附件、INLINE 和其他终态继续走[冻结 03 的 V2 基线](aiclaw-server-v2-design.md)。附件扩展采用 [#142](https://github.com/hua0424/aichat-plugins/pull/142) 的单步整件上传；[#545](https://github.com/huaaichat/aichatoverview/issues/545) 的分段、偏移和封存只供将来的差异比较。双适配器与 Host 实施见 [#552](https://github.com/huaaichat/aichatoverview/issues/552)，长终稿的回环实测见 [#554 验收记录](aiclaw-host-markdown-acceptance.md)。插件侧按本页固定版本交付，跨端映射在后端重构完成后协商。

## 版本与编码

- mock 登录在 `capabilities` 增加 `markdownResult:{protocol:"aiclaw.mock.markdown-result.v1",maxAttachmentBytes:52428800}`；保留 `maxTextBytes:262144` 和现有 WS `v:2`。仅在显式配置的回环 mock 和精确匹配的能力下启用扩展；缺失、未知版本或非法上限时，长正文保留在本机，终稿 outbox 记录不可投递。每次登录读取上限，已有终稿始终使用原字节和摘要。Bearer 和可用的当前 `connectionEpoch` 由既有现行会话取得。
- Host 将每个 CRLF 替换成 LF，拒绝剩余单独 CR、开头 U+FEFF 和无法严格编码成 UTF-8 的输入。保留其他码点、空格及末尾换行；无需 Unicode 归一化。上传端只接受这样生成的规范字节，收到非法 UTF-8、BOM 或任意 CR 直接拒绝。长度按正文字节计，与 JSON 转义或字符数无关。
- `byteSize <= 262144` 使用冻结的 `{kind:"TEXT",body:{text}}`；`byteSize >= 262145` 且在声明上限内使用完整的 Markdown 附件。超过单件限额记录本机 `RESULT_ATTACHMENT_TOO_LARGE` 并保留完整终稿，停止该次投递，零成功回复、零 seq 增量。
- `contentSha256 = lowerhex(SHA256(bytes))`。INLINE 的 `resultDigest = lowerhex(SHA256(UTF8("COMPLETED\n") || bytes))`。附件的 `resultDigest = lowerhex(SHA256(UTF8("COMPLETED\nMARKDOWN_ATTACHMENT\n" + decimal(byteSize) + "\n" + contentSha256)))`。十进制用 ASCII 无前导零，哈希用 64 位小写十六进制，附件摘要前像无末尾换行。`||` 表示字节拼接。凭据、代次、引用 ID 和请求 ID 均不进入摘要。其他终态继续按冻结公式计算。

Host 本机约定为实例配置 `mockMarkdownResult: true` 且 origin 使用回环 IP 字面量。未开启或能力不匹配时记录 `RESULT_ATTACHMENT_UNSUPPORTED`。本机文件缺失或校验失败时记录 `RESULT_ATTACHMENT_LOCAL_INTEGRITY`。mock 通过测试接口为特定房间及成员代次签发真人 Bearer。上述选项、诊断及测试接口只供插件/mock 使用。

## 上传与认证

`PUT /api/v2/mock/plugin/runs/{runId}/markdown-result`，整个请求体为规范 Markdown 字节流。按请求流读取到有界临时存储并增量校验。

| 必填请求头 | 值 |
| --- | --- |
| Authorization | `Bearer <plugin-access-token>` |
| X-AIClaw-Protocol | `aiclaw.mock.markdown-result.v1` |
| X-Connection-Epoch | 当前 ready 连接代次的原字符串 |
| Content-Type | `text/markdown; charset=utf-8` |
| Content-Length | `byteSize` 的 ASCII 十进制，无前导零 |
| X-Content-SHA256 | `contentSha256` |

字段按 HTTP 规则大小写不敏感，值按表校验。请求需有 Content-Length，拒绝 Transfer-Encoding、Content-Encoding、重复必填头及 Range/Content-Range。入口在读取和分配前验证认证、协议及归属，再判断大小与容量。runId 指既有许可绑定的运行；mock 从账本取得实例、投递、触发消息、房间与原成员代次，核验当前连接及可见性（含撤权、双向屏蔽和成员代次）。登记事务再次检查同一围栏。请求路径中的 runId 按 V2 不透明 ID 传递，认证实例由 Bearer 决定。若在消费完正文前拒绝，关闭连接或丢弃完整请求体后才复用连接。真人 Bearer 不能写入。

业务幂等键为账本的 `(aiclawId, runId)`，并以 `(byteSize, contentSha256)` 比较内容。首次完整验证并持久登记、同内容的有效重试均返回 200 JSON：

```json
{"attachmentId":"att-r1","byteSize":262145,"contentSha256":"c4455db663f0afd7891890fe22717f626d67cbbc2b6341af09643c72b7345137","stagedExpiresAt":"2026-01-01T01:00:00.000Z"}
```

`attachmentId` 是 mock 分配的全局唯一不透明字符串，`stagedExpiresAt` 为首次登记时计算的 UTC 毫秒时间，重试原值返回，发布后仍保留原登记值。对同 key 的已登记记录，异长度或摘要返回 409，同元数据须完整重读和校验才可返回同一引用。两个并行请求可各有临时文件，只有首个有效登记占一份持久配额；二者在登记处串行裁决。登记、扣额和对象可见状态需原子生效。部分或坏对象随本次请求清理；失联、超时、丢响应、切连接或 mock 重启一律从同一终稿重传整件，使用当前代次。传输结束但实际短读且仍可应答时为 422，连接已断时以传输失败处理。整件的实际字节和申报大小须一致，HTTP 定界外的字节不能写进该对象。

## 终稿、发布与恢复

1. Host 先持久提交不可变终稿和 outbox 记录，包含原 run/delivery 绑定、字节或已耐久的文件引用、长度、内容哈希、结果摘要和阶段。记录提交前对象须已写完并可在崩溃后读取；可用本机事务或同步落盘加原子提交指针。任何未提交残片按原执行恢复规则处理。
2. 上传取得引用后验证回传元数据，并原子关联到原 outbox。若响应丢失或引用尚未提交，恢复后整件重传取得同引用。引用落盘后，直接恢复结果投递；文件缺失或哈希失配时保留诊断并隔离，整条路径零新增 Session/prompt。暂态网络、408、503 和配额按退避重试，配额遵循 `Retry-After`；401 按既有会话预算更新认证，404 仅在发现连接切换且仍获原 run 授权时用新代次重试。确认撤权、协议错误、过期、上限、校验不符或冲突后停止自动投递，保留本机终稿和失败原因。
3. 主动回报沿用 `POST /api/v2/plugin/runs/{runId}/result`，Bearer、JSON、现有 `connectionEpoch`，另带 `X-AIClaw-Protocol`。请求为 `{"connectionEpoch":"e2","state":"COMPLETED","result":{"kind":"MARKDOWN_ATTACHMENT","body":{"attachmentId":"att-r1"}}}`。刷新走同一持久记录的 `{v:2,type:"run.snapshot",requestId,payload:{runId,state:"COMPLETED",result,terminal:true}}`，复用当前 RPC socket 作为连接围栏与登录能力。引用未落盘时按 V2 的非终态 `UNKNOWN_AFTER_RESTART` 返回 `terminal:false`，快照只读本机记录；没有新 WS 帧。摘要不作为 wire 字段；mock 对附件回报仅接受上述 kind/body 形状及 COMPLETED 终态。
4. mock 在一个事务中复核当前 run 归属、权限和已验证的同 run 引用，从对象登记元数据复算摘要。首次成功产生一个 FILE 回复和一次 seq 增量，将终态、回复指针、对象的发布绑定、房间 seq 和事件 outbox 同时提交。mock 回复投影包含 `messageId`、`roomId`、`seq`（字符串）、`inReplyTo`、`type:"FILE"` 及 `attachment:{attachmentId,fileName:"result.md",contentType:"text/markdown; charset=utf-8",byteSize,contentSha256,expiresAt}`。刷新与主动请求合流，一律按同一 run/resultDigest 裁决。重复提交返回原 V2 200 投影 `{runId,state,roomId,inReplyTo,terminal:true,replyMessageId,replySeq}`，无新增回复或 seq；异摘要为 409。已发布对象到期后，同一合法提交仍返回原指针，靠保留的元数据复算；失权优先返回 404。刷新内的拒绝对应同一结果裁决码，由 mock 的刷新调用方观察，无新增插件 WS 帧。
5. 本机收到确认后按 outbox 认领版本原子记录成功；丢失确认仍可原样重试。重连、重启、同 run 的查询、任何上传或提交结果都不另授执行许可。已提交终稿仅进入对账/投递，旧连接的响应不得覆盖当前认领。

## 下载与容量

`GET /api/v2/mock/messages/{messageId}/attachments/{attachmentId}/content` 使用同一协议头及 mock 为真人读者签发的测试 Bearer。每次按已发布消息与附件的绑定复核读者当前可见性、原授权代次和屏蔽；公开路径中的 ID 只是引用。未发布、错消息、跨房间、失权返回 404，已获授权且到期返回 410。成功为 200 全件，响应头含 `Content-Type: text/markdown; charset=utf-8`、`Content-Length`、`X-Content-SHA256`、`Content-Disposition: attachment; filename="result.md"` 和 `Cache-Control: private, no-store`。本版 GET 忽略 Range 并发全件，其他方法为 405。客户端比较授权消息元数据、响应头与实际字节数和 SHA-256，通过后才打开或保存；断流/不符丢弃残片，重新授权后可重试。重新打开须重新鉴权，已下载原件无法远程召回。读取准入已完成时，其单次在途流可结束；撤权与发布按事务先后裁决，撤权先则零新发布，发布先则保留终态和消息身份，后续读取拒绝。

| mock 配置 | 默认值与裁决 |
| --- | --- |
| `maxAttachmentBytes` | 52428800（50 MiB），配置范围 262145–52428800 |
| `maxInstanceBytes` / `maxTotalBytes` | 104857600 / 536870912，按实例和服务统计已登记、尚未清理的实际字节 |
| `maxConcurrentUploads` / `uploadTimeoutSeconds` | 全局 4 / 60 秒，从请求准入到登记完成；临时占用最多并发数 × 单件上限 |
| `stagedTtlSeconds` / `publishedTtlSeconds` | 3600 / 259200，从首次登记 / 首次发布分别起算；`now >= expiresAt` 即到期 |
| 时钟及数据根 | 可注入时钟、独立临时根目录；重启场景重用本轮根目录 |

启动时设置正整数配置，持久配额均须至少容纳一件，服务额度不小于实例额度。容量在登记事务中扣除，超额为 429；暂存按并发限制控制。开机和下一次相关请求前回收失去活请求的临时对象、无活跃读流的过期对象并释放配额。已准入流结束后方可回收其占用。run 账本存续期间保留 ID、摘要、状态、过期和发布指针等墓碑元数据；未发布过期后禁止重新暂存或发布，已发布过期后禁止重新上传和下载，原终态幂等仍可查询。重试不延长期限。测试结束清理独立数据根。

### HTTP 错误

错误沿用 `{requestId,error:{code,message}}`，头 `X-Request-Id` 对应 `requestId`；各尝试独立分配。错误体不返回对象元数据、部分上传进度或凭据。鉴权和归属优先于对象状态、配额及过期裁决；语法不合法而无法解析路线时可先返回 400。对已登记上传先判断过期，再比较元数据；已登记同内容重试不重复扣持久配额。发布按引用归属、既有终态、暂存到期的顺序裁决。

| 状态 / code | 触发条件 |
| --- | --- |
| 400 `INVALID_ARGUMENT` | 协议头缺失/不匹配、头或结果形状非法、上传低于 262145 字节、INLINE 超限 |
| 401 `UNAUTHORIZED` | Bearer 无效、过期、已吊销或角色错误 |
| 404 `RUN_NOT_FOUND` | run 未绑定、错实例、旧 epoch 或运行失权 |
| 404 `ATTACHMENT_NOT_FOUND` | 下载无权、绑定不符或未发布；提交引用未知、未验证或非本 run |
| 405 `METHOD_NOT_ALLOWED` | 扩展端点方法不支持，`Allow` 为 PUT 或 GET |
| 408 `UPLOAD_TIMEOUT` | 整件上传超时，清理临时对象；可退避后整件重试 |
| 409 `ATTACHMENT_CONFLICT` / `RUN_RESULT_CONFLICT` | 同 run 已登记另一对象 / 已有异摘要终态；对已有非附件终态上传也返回 `RUN_RESULT_CONFLICT` |
| 410 `ATTACHMENT_EXPIRED` | 获授权后的对象过期；原终态同摘要重试按已发布规则裁决 |
| 413 `RESULT_ATTACHMENT_TOO_LARGE` | 上传申报长度超过单件上限 |
| 422 `ATTACHMENT_INTEGRITY_MISMATCH` | 实际长度、SHA-256 或规范编码不符 |
| 429 `ATTACHMENT_CAPACITY_EXCEEDED` | 并发或持久配额超限（已登记同内容重传只受并发限制），`Retry-After: 1`（秒） |
| 503 `ATTACHMENT_UNAVAILABLE` | 存储暂不可用；已经开始传输时中断连接 |

## 样例与验证

[固定正反样例](../tests/fixtures/aiclaw-mock-markdown-result-v1-examples.json)含生成式正文、期望摘要及 HTTP/恢复场景。仓库根目录执行 `python3 scripts/validate-aiclaw-mock-markdown-result.py`，仅需 Python 3 标准库和仓库文件。线上的并发和进程崩溃断言由 [mock 验收](aiclaw-server-v2-verification.md#markdown-结果附件-mock-验收) 执行；此离线校验覆盖协议标识、固定字节和摘要向量、结构及本协议的链接。

后端就绪后，对照能力声明和路由、run/连接/成员授权、协议及错误映射、摘要域和历史记录兼容、对象存储与发布事务、配额和保留期、下载完整性和 HuLa 的消息投影。再用真实双副本和客户端验证 [首次对外开放](aiclaw-server-v2-verification.md#首次对外开放验收)。
