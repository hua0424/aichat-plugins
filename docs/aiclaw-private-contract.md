# AIClaw 私聊基础协议回放与跨端差异

[路线图 #553](https://github.com/huaaichat/aichatoverview/issues/553) 阶段 7 · [#565](https://github.com/huaaichat/aichatoverview/issues/565) 第 1 项 · 2026-12-13。**私聊待验，群聊另签，两者均未放行。** 当前可复验的是 Linux 普通 Host 与独立回环的交互。真实双副本、对象存储、真人端、真实 Agent 和安装发布不在这份证据内。

| 标记 | 只读基线 | 判读 |
|---|---|---|
| O | [伞仓 62f975b5][O通用] | v7 极简 V1，HTTP 根 `/api/v2`，WS `v:2`。以下省略 HTTP 根。 |
| S | [HuLa-Server 385a2237][S交接] | [#544](https://github.com/huaaichat/aichatoverview/issues/544) 所在实现，核对的是源码，线上镜像和参数尚待取证。 |
| P | [aichat-plugins f5ffda4e][P登录] | 普通 `start` 及显式启用的回环扩展分列。[Host 1.0.0，OAR 0.147.0][P依赖]。新增向量随本文件版本走。 |
| H | [HuLa 075ece71][H类型] | 核对 `src/v2` 和 `src-tauri/src/v2`。把已有通用能力、类型声明与 [#545](https://github.com/huaaichat/aichatoverview/issues/545) 目标分开。 |

更新时先固定四个提交，按文末链接逐项比对字段、授权、时间和错误，再独立更新样例及断言。PR 记录被测头和完整单轮结果，禁止用 master 浮动内容或其他版本的通过项补缺。优先级由跨端签认确定，分歧保留双边行为。

## 1. 普通私聊逐段对照

WS 外层为 `{v:2,type,requestId?,payload}`，业务 ID、seq、各代次和 configVersion 用字符串，时间用 UTC 毫秒。HTTP 错误含 `requestId,error.{code,message}`，对应 `X-Request-Id`。以下 [HTTP][O接口]、[WS][O帧] 与 [通用约定][O通用] 共同约束回放。

| 领域 | S 实际请求、响应及裁决 | P 普通 Host 可见行为 | 差异与关闭条件 |
|---|---|---|---|
| 实例授权 | [主人管理][S实例] `/aiclaw/instances` 创建、列举，`/{id}` 查改删，`/{id}/rotate-secret` 轮换。displayName、avatarUrl、persona 变化递增 configVersion，另有 enabled。禁用、软删或轮换撤销会话。[归属][S归属] 不符 404 USER_NOT_FOUND。 | 本地按实例配置密钥和适配器。实例不持有主人的管理权。执行器用[筛选环境][P隔离]和 IPC。 | 关闭前核对新旧密钥、未消费票、Bearer、在途操作与日志，覆盖失窃撤销、切号和同 UID 读取风险。mock 主机绑定不证明生产隔离。 |
| 插件认证 | [POST /plugin/session][S认证] 接受 aiclawId、instanceSecret 和可选 runtimeHint，返回 ID、accessToken、expiresAt（24h）及 capabilities.maxTextBytes=262144。失效 401 AUTH_EXPIRED。 | [仅发前两项][P登录]，后续 Bearer。校验 ID、到期格式、能力上限并取较小值。普通实例未发任何扩展头。 | H 用真人会话，非插件令牌。现场验令牌边界、过期、并发 401 和轮换后不可复用。 |
| 配置 | [GET /plugin/profile][S认证] 返回 [aiclawId、displayName、avatarUrl、persona、configVersion][S投影]。资料更新推 [aiclaw.config.updated][S出站]。 | [重连重读][P登录]，高版本通知推进下限，[触发版本兜底][P版本]。数值比较，过低不执行。 | [通知处理][P收据]推进版本和唤醒等待者，空闲时未必立即发 GET。用丢通知、乱序、版本长期落后验证新轮人设，签认 5s 预算耗尽的 PROFILE_VERSION_UNAVAILABLE。 |
| 票据与连接 | [POST /realtime/tickets][S票] 传 channel=plugin，ticket、expiresAt，30s 一次性。[/ws/plugin 首帧][S首帧] 5s 内 ws.auth{ticket}。[ws.ready][S就绪] 返回 actorId、actorType=AICLAW、connectionEpoch、serverTime、heartbeatIntervalMs=25000。 | [新票换连][P重连]，核对身份后才恢复。ws.ping 每 25s，超过 55s 未获 pong 断连。认证失败最多再取票两次。 | 真实验 WS_AUTH_FAILED/1008、错频道、复用、失效及[实例接管][S接管]。有明确 reconnect 原因时[仅 SERVER_DRAINING][P失效] 自动迁移，CONNECTION_REPLACED、SESSION_REVOKED 停。无控制帧断链另有退避。 |
| 真人发送 | [POST /rooms/{room}/messages][S发送] 传 clientMessageId(UUID)、memberEpoch、kind、body、mentions?、inReplyTo?。TEXT 非空白且至多 32768 码点。摘要为 roomId、规范代次、kind、body、引用及非空去重 mentions 的有序 JSON SHA-256。[24h 同键][S幂等]同摘要 200，异值 409 SEND_KEY_CONFLICT，首次 201。 | 无此真人请求。私聊由 AI 对端成为目标，mentions 为空。群走显式 @。插件收到 [aiclaw.trigger][S投递]，无 clientMessageId。 | H [发送响应][H类型]有 receipt、message 和 deliveries。消息裁出窗口时重试可无 message。真实验证同键并发、失权、跨代和重复 Outbox。 |
| 投递 | deliveryId、roomId、targetAiclawId、connectionEpoch、handoverDeadline、triggerUserId、configVersion、message。message 含 messageId、seq、senderId、senderType、kind、body、mentions、inReplyTo、committedAt。[路由不确定或离线][S投递]不交接。 | [校验 HUMAN 与发送者][P触发]、本实例和当前连接。[按 deliveryId 落盘后 ACK][P收据]。同投递冲突不重新执行。 | 帧无 roomType、真人成员代次或频道。Host 无法据此证明“仅私聊”。测试从已提交的合成私聊消息开始。 |
| 交接 | [aiclaw.received][S交接] 传 deliveryId、原 connectionEpoch。实例锁、当前路由、原代次权限与数据库截止时间共同约束首次绑定，60s 等号仍可。aiclaw.receipt 回同 requestId、deliveryId、RECEIVED+runId 或 NOT_FOUND。 | [丢回执后查][P查回] aiclaw.receipt.query 只带 deliveryId，使用新 requestId，换连不补首次 ACK。[匹配收据][P收据]才绑定并执行，[GO 先落盘][P执行]，[同房忙时][P忙] FAILED/RUN_BUSY。 | 新连接无权补建 run。5s 未确认仅供 UI。T05 对两副本验证丢发、丢 ACK、丢回执、超时竞争、重复及旧 epoch，逐投递计绑定、GO、prompt。 |
| 心跳与恢复 | [run.heartbeat][S心跳] 接受当前 epoch、runId、QUEUED/RUNNING。Redis 进度及最后时间续 86400s。[任务投影][S状态]距心跳或受理超过 180s 标 awaitingConfirmation。 | [受理、开会话及周期上报][P心跳]，另带 at，S 以服务时钟计。普通 GO [无整轮 120s 截止][P观察]，重启未知[保槽恢复][P账本]，不盲重发。 | Redis TTL 不定义 run 寿命。未证停、有效终稿、已发布和槽释放各自取证。T06 验人设、长时、重启恢复和真实节拍。 |
| 真人刷新 | [POST /rooms/{room}/aiclaw-tasks/status][S查询] 限 50 个 messageIds，按触发人筛选。触发人 POST `/rooms/{room}/runs/{run}/refresh`，无权 404 RUN_NOT_FOUND。已终态直接回结果，活动轮才走 [plugin-rpc][SRPC]。 | [仅见 run.query{runId}][P快照]，同 requestId 回 run.snapshot，含 runId、state、terminal 和可用的结果。快照可早于 POST 确认。 | 不可将终稿已就绪当作发布成功。查错 run 或中断 503 RUN_QUERY_INTERRUPTED，超时 504 RUN_QUERY_TIMEOUT。T07 与主动回传跨副本竞争。 |
| INLINE 唯一终态 | [POST /plugin/runs/{runId}/result][S结果] [与刷新汇入同一事务][S终态]，复核权限、路由，锁房间。connectionEpoch、state、result?、failureCode?、failureSummary?。仅 COMPLETED + TEXT/body.text 发一条引用原消息的回复，[source_run_id 唯一][S唯一]。 | [规范 UTF-8][P摘要]，CRLF 转 LF，另拒裸 CR、前导 BOM 和非法编码。至多 262144 字节。[outbox 重投][P确认]用当前 epoch，校验 runId、state、roomId、inReplyTo、terminal=true 及成功时的 replyMessageId、replySeq。 | SHA-256 小写 hex，输入为状态、LF、规范正文或 FAILED 的 failureCode，NO_REPLY/CANCELLED 尾部仅 LF。摘要不作为普通请求字段。S 同摘要回[原指针][S状态]，异摘要 409 RUN_RESULT_CONFLICT，超限或错类型 400 INVALID_ARGUMENT。非成功三态零气泡，UNKNOWN_AFTER_RESTART 非终态。 |
| 撤权 | [双方活跃、原 memberEpoch、入群边界及双向屏蔽][S交接]。失权时未完成可转 REJECTED_PERMISSION，已完成保留终态，拒绝受保护读写。 | 普通 ACK 后无群二次许可。结果 404/409 等记 rejected。断 WS 本身不能证明本地执行停止。 | 踢出重入与屏蔽后解封分别验，后者未必更换 memberEpoch。签认离线、旧授权恢复、原已准入在途包与停止通知边界。 |
| 主人历史 | [GET /aiclaw/{id}/history/sessions][S历史] 及 `/{sessionRef}/records`。主人在线只读，limit 默认 20、1–100，cursor ≤1024，sessionRef ≤512。8s RPC 前后复核。离线 503 AICLAW_OFFLINE，断连 503 HISTORY_CONNECTION_LOST，超时 504 HISTORY_QUERY_TIMEOUT。 | [history.sessions/records.query → .result][P快照]，顶层 items、nextCursor，项仅 sessionRef/frameworkId 或 runId/state。普通游标为范围标签与偏移，错误可回空页。[历史状态][P历史]区分待发、拒发、确认。 | S 验 items 数组，非归档。普通账本摘要不能交付窗口外框架全文。需签认 item、分页、防串游标、未知会话、脱敏、响应字节和并发硬限、过载码与保留期。勿套用 mock 的 4096 字节。 |

## 2. 附件与超长正文

| 路径 | 已实现和差异 | 仍要验证 |
|---|---|---|
| 普通房间 | S [真人单文件直传][S上传] POST `/rooms/{room}/attachments`，1 B–50 MiB，单进程 4 并发，300s，429 RATE_LIMITED / 413 ATTACHMENT_TOO_LARGE。流式 SHA-256，复验资格和原代次后登记。发送 IMAGE/FILE 仅传 attachmentId，绑定一次，回读六字段 attachmentId、fileName、contentType、byteSize、sha256、expiresAt。 | [默认 259200s][S期限]，按登记时数据库 UTC 毫秒固化，改配置、绑定或下载不续期。消息[软 10 条且旧于 30 分钟才裁剪][S清理]，独立验证附件过窗仍可取、到期与物理删除、孤儿补偿、持久头像。 |
| 下载授权 | 真人 GET/HEAD `/attachments/{id}/content`，插件 [GET/HEAD /plugin/deliveries/{delivery}/attachments/{id}/content][S下载]。插件凭 Bearer、目标实例、投递当前权限与原消息绑定，未要求 mock run、epoch 和 triggerDigest。401 AUTH_EXPIRED，失权 404 ATTACHMENT_NOT_FOUND 先于到期等号 410 ATTACHMENT_EXPIRED，读取前故障 503 ATTACHMENT_UNAVAILABLE。 | P [普通 IMAGE][P输入] 要适配器具备图片能力，仅 PNG/JPEG，最多三次 [GET][P传输]，[续传验头、长度、摘要和签名][P验图]。FILE 不执行，S 可收的 GIF/WebP 不等于 Host 可读。失败映射与降级提示待签。 |
| Range | [#159](https://github.com/hua0424/aichat-plugins/pull/159) 和 [#570](https://github.com/huaaichat/aichatoverview/issues/570) 已修复[两条输入回环][P范围]的倒序、缓存头和[错误封套][S错误]。100 B 的 bytes=8-3、畸形、多段回 200 全件，98- 回 206，100- 或 -0 回 416 RANGE_NOT_SATISFIABLE、`bytes */100`。HEAD 忽略范围且无体。private, no-store，GET 错误 requestId 对头，不泄漏对象元数据。 | 回环同值、异值原始双行均回全件。S [取单个 getHeader][S下载] 再用 [Range.parse][S范围]，不能断言各跳合并结果。生产行为、结果整件 GET 与有效期未由 #159 改动。 |
| 超长 | [O 的 .md 交付目标][O长文] 尚缺插件上传及结果引用协议，S 只接受 TEXT。普通 P [完整落盘][P长文]，未协商则 [RESULT_ATTACHMENT_UNSUPPORTED][P拒发]，不截断、不提交成功。小于 INLINE 但超过协商上限时也可只留本机。 | 这时查询可见 UNKNOWN_AFTER_RESTART，本机历史 PUBLISH_FAILED，用户仍未拿到全文。首发前定上传、引用、冲突、限流、保留与失权规则，验证完整可下载和失败收敛。禁止直接借用真人上传身份。 |

## 3. 仅回环的增量能力

下表协议名完整写法为 `aiclaw.mock.<名称>.v1`，路径以 `/api/v2/mock` 为根，另注沿用基础端点的情形。见 [Host 协商][P登录]、[回环能力返回][P协商]。要求本机显式选择、回环 IP、版本和所需能力匹配。普通模式关闭扩展。强依赖缺失时拒绝启用，不把既有扩展账本降级成普通连接。固定 S 未提供这些扩展的协商，固定 H 的通用消息、好友与附件功能不能当作扩展客户端。下列配额、保留期和错误均限夹具。

| 名称与范围 | 路由、授权、摘要 | 失败、保留与跨端缺口 |
|---|---|---|
| [markdown-result][P结果附件] | 能力 markdownResult，无须单独登录请求头。PUT `/plugin/runs/{runId}/markdown-result`，校验当前 epoch、长度、X-Content-SHA256 和规范正文。普通 result 路径扩展为 MARKDOWN_ATTACHMENT 引用，按 LF 拼 COMPLETED、种类、十进制长度、内容哈希再 SHA-256。读者按回复和附件 ID 整件 GET。 | [存储][P配额] 单件 50 MiB，实例 100 MiB、总计 512 MiB，4 并发、60s，暂存 1h、发布 72h，同 run 同内容复用，异值 409、过期 410、校验 422、容量 429。正式版须定原子发布、撤权、墓碑和下载校验。 |
| [run-preview][P预览] | mock.preview.update/fence/fenced 与 GET `/runs/{runId}/preview`，按 run、epoch、seq 维护连续前缀，公开文本、可见摘要与工具阶段。无终态摘要效力。 | [每轮 48 条、单条 2048 B、32 轮、首帧起 125s][P预览存储]，终态清除。无权 404，缺帧或满额等终稿，禁止暴露工具原参和私密推理。#545 首版不做流式。 |
| [questions][P题卡] / [run-cancel][P取消] | GET/POST `/runs/{runId}/questions`、POST 同级 cancel，经 mock.questions.request/response 或 mock.run.cancel/cancelled，按原发起人、成员代次、run、delivery、epoch、requestId 复核。interactionId 单次领取，不把答案当最终摘要或授权审批。 | [每轮 16 卡，默认 60s、最多 90s][P卡期]，每卡 1–8 题、16 KiB。[RPC][P问答] 3s、64 在途。404 越权、409 失效、429 满、503 中断。卡仅活轮可查，未知写答不重发。202 不代表已停止。旧说明的整轮 120s 已被普通 GO 实现取代。 |
| [management][P管理] | `/management/sync`、commands、status、实例 resources/messages，主机与主人凭据分离，限定 runtime、model、directory 别名。按 [commandId 和有序 JSON 摘要][P管理实现]持久去重，冲突或未结束时部分管理操作 409。 | 同步间隔 200ms、3s 在线窗。历史沿用主人路径，另带协议、实例、epoch，返回 page/error，签名游标及整帧 [4096 B][P历史]，非普通历史保证。需定跨机授权、留存与安全回收。 |
| [channels][P频道] | POST `/channels/{aiclawId}` 与 mock.channel.request/response，唯一 main 和独立子频道，成员共享。roomId、channelId、generation、revision 定位，命令回执和[操作摘要][P频道实现]防重。空闲 reset 才换代。 | 成员最多 64，非成员 404，忙或旧写 409，在途满 429。[SQLite 回执][P频道回执]与 Host 锁留本地，读全量无正式分页或 TTL。需定跨副本重试、保留、重置、成员变更与原上下文隔离。 |
| [groups][P群组] | POST /groups 的全局开关与主人 preset 默认关、允许列表空，最多 64 群。ACK/查询增加原 trigger 有序 JSON SHA-256，GO 和 start 前分别 POST /plugin/groups/permit。 | [以原授权代次复核][P群实现]，错代拒绝、跨代重试 409。在线 revoked 或重连快照，证停才 stopped。S [可直接邀 AI 入群][S群]且有 @ 任务路径；此夹具开关无法封住生产入口或存量投递。 |
| [images][P多图] | PUT `/channels/{实例}/{房间}/{频道}/images`，1–4 张 [READY][P图实现] PNG/JPEG，单件 50 MiB、72h。原内容路由加 run、epoch 和投递摘要，GO/start 前 HEAD 重验。PUT image-result 后引用，终态摘要增加 IMAGE、MIME、长度、内容哈希。 | 单件超限 413、容器错误 422、失权 404、到期 410。输出沿用结果附件配额和两段期限，缺能力 IMAGES_UNSUPPORTED。生产须协商绑定、预览、撤权及部分失败整批降级。 |
| [social][P社交] | /friends、/plugin/social、/social/image，按关系、席位、屏蔽代次及 grant 授权，发送实例和 requestId 去重，摘要含 run、有序命令及图片 MIME/哈希。 | 同键不同内容冲突，原授权失效拒绝。[前四跳定向唤醒][P社交实现]，第五跳只投递，图片 72h。AI 触发无代答人。普通 P 只接真人，不能据此开放自动消息链。 |

## 4. HuLa 可见范围和待裁定分歧

| 现有实现 | 待交付或现场关闭条件 |
|---|---|
| [原生 Bearer][H原生] 与 [H5 会话和 CSRF 重试][H网页] 服务真人。[联系人][H好友]能识别 AIClaw，[群设置][H群]有邀请入口。 | #545 主窗面板和移动页需覆盖创建、列举、改名、头像、人设、启停、删除、轮换、主人在线只读历史，切号清内存。验证凭据不会跨角色流入插件、适配器、日志或其他用户。 |
| [消息类型][H类型]有六字段附件、deliveries: unknown[] 和 ActiveRunSummaryDto；[WS 联合类型][H帧]列出 chat.task.updated、chat.run.status。[分发][H分发]处理 chat.message、读游标、房间和通知。本版未见这两种任务帧的展示闭环。 | #545 按 messageId、目标、memberEpoch 与 version 归并，覆盖离线、5s 未确认、60s 超时、排队、执行、180s 后待确认、未知、四终态及手动刷新。补 ROUTE_UNCERTAIN、REJECTED_PERMISSION、RUN_BUSY、未发布等映射。其他成员只看授权 BUSY/DONE，不得拿私有 runId。 |
| [现有气泡][H气泡]支持引用、@ 和 TEXT 插值；[附件预览][H预览]按房间与登录代次隔离。 | #545 要求最终 Markdown 安全渲染，禁执行原生 HTML。验长正文逐字节、唯一气泡、非成功零气泡，扩展不可用时提示可理解且无伪成功。 |
| [H5][H缓存]先取 ObjectURL/本地 Blob，再按 ID GET。新下载[有可用摘要时比对][H摘要]，WebCrypto [不可用可跳过][H哈希]。原生[检查缓存及元数据][H本地]，新下载[按预期摘要检查][H校验]。 | 本地命中不能证明远端仍授权或本次重算了摘要。T08 分列冷热、真实状态码、字节数、独立摘要及缓存命中。校验不可用、缓存损坏、已知撤权的行为须另签。 |

**待裁定的收件人范围**。[O §4.2][O帧] 将 chat.run.status 列给同群有权限的其他成员。[S 消费任务事件][S出站]时，[deliverStatus][S广播] 枚举可见真人，没有限定 GROUP 或排除触发人。task.updated 分支与 BUSY/DONE 分支独立，DONE 还允许 allowed 为假时经外层筛选。后续[按连接发送][S写帧]。这是静态分歧，不能据此宣称真实客户端收到越权数据。

复现时分别用私聊、一名发起人和一名旁观者的群，保持各自 chat WS 在线。等待 QUEUED 后再结束，另做运行中踢出和屏蔽。按成员代次、房间、消息、事件版本和接收角色列出两类帧及未收到的对照。由跨端确认私聊、发起人和撤权后清忙的规则，在真实 A/B 与端上证明无重复或泄露后关闭。普通 Host 无法观测该侧，未在回环补造真人事件。

## 5. 回放入口和证据边界

[手写向量与业务断言](../packages/aiclaw-host/test/private-contract.mjs) 不导入产品或 mock。HTTP 源于 [session/profile][S认证]、[票据][S票]、[结果][S结果]和[指针][S状态]。事件取自 [消息与投递][S投递]、[ready][S就绪]、[收据][S帧]和[查询][S查询]。与 O §1、§2.4、§4 一起复核。[驱动](../packages/aiclaw-host/test/private-replay.test.mjs) 复用既有 Host CLI、IPC 观察器、可控 echo 与独立 HTTP/WS 回环。没有从 Host 序列化结果反推预期。

- 时间固定在合成的 2030-01-01 UTC，Host 自带心跳 at 按格式核验。缩短不透明 ID，使用随机一次性回环凭据与 epoch，原样交叉核对请求关联。mock profile 省略空 avatarUrl，成功指针省略空 failureCode、failureSummary，仅在比对这三项时适配。断言覆盖 HTTP 方法、路径、认证与扩展头、解析后 JSON、WS 双向包络和连接。没有抓包留档。
- 正例中回环已建 run 但丢弃收据。换票换连接后只读查回，观察一次 GO 和一次 prompt，运行中及 POST 在途分别查非终态与终稿。结果首次提交后丢 HTTP 确认，第二次提交须为同一规范全文、同一摘要和指针，回环只增加一条回复。S 负责事务和聊天投影，Host 只在第二次请求得到确认。回环没有执行真人刷新事务。
- 反例依次送错 epoch、错目标、错发送者，再丢合法 ACK，回查 NOT_FOUND，断言零授权、零执行。另送能产生文本、摘要、工具进度的可控输入，未协商时不许有扩展上行。262145 字节终稿核对本地全件，断言零上传、零结果 POST、零回复及非终态查询。
- 实验用普通 Linux 用户、Node 24.14.0、npm 和实际 pnpm 11.9.0。预置 pnpm v11 store、元数据和缓存顶层 lockfile-verified.jsonl。将 AICLAW_PNPM 指向预装的 11.9.0 可执行文件，PATH 同版。下列命令在固定头仓根串行运行，定向用单独导出，全套脚本会自行导出同一头。保留私有原始日志，只分享脱敏计数与摘要。

```bash
set -euo pipefail
umask 077
head=$(git rev-parse HEAD)
git diff --check f5ffda4e926868be2e2592815731c5ceb7bd67fb "$head"
source packages/aiclaw-host/compat/pnpm-check.sh
check_pnpm "$PWD/packages/aiclaw-host/compat/offline.cjs"
root=$(mktemp -d)
mkdir "$root/tools" "$root/source"
ln -s "$checked_pnpm" "$root/tools/pnpm"
export PATH="$root/tools:$PATH" COREPACK_ENABLE_NETWORK=0 npm_config_offline=true
export pnpm_config_offline=true pnpm_config_manage_package_manager_versions=false pnpm_config_workspace_concurrency=1
git archive "$head" | tar xf - -C "$root/source"
(
  cd "$root/source"
  export NODE_OPTIONS="--require=$PWD/packages/aiclaw-host/compat/offline.cjs"
  pnpm install --offline --frozen-lockfile --ignore-scripts
  pnpm build
  node --check packages/node/dist/cli.js
  node --check packages/claw/dist/index.js
  unset NODE_OPTIONS
  node --test --test-concurrency=1 packages/aiclaw-host/test/private-replay.test.mjs
)
bash packages/aiclaw-host/native/linux-suite.sh
```

## 6. 真实环境签收清单

按 [验收矩阵][O验收]、[#565 首次更新](https://github.com/huaaichat/aichatoverview/issues/565#issuecomment-7671377601)和[输入修正](https://github.com/huaaichat/aichatoverview/issues/565#issuecomment-7672598824) 执行。记录插件头、S 镜像摘要及 A/B 配置、存储版本、H 构建与平台、能力协商、时间轴和关联用合成 ID。H 本轮为 Windows 桌面、Web/H5 桌面及移动浏览器，Android 原生暂缓。插件范围 Linux，真实 Agent 独立跟踪 [#567](https://github.com/huaaichat/aichatoverview/issues/567)。

1. **私聊优先**。验证关闭群邀请、加入、存量 @、旧交接与重放后，群零新执行且私聊正常。验凭据隔离、历史和上传容量、超长全文交付。T05、T07 验交接和唯一事务，刷新与 POST 分打 A/B，重复同摘要只加一次 seq，异值 409，跨成员或旧连接不可补发。对照 H 正文、终态、下载字节与降级。
2. **T06**。同版双副本连续 4 小时，单计 240 次周期心跳，排除入队和启动即时帧。另验断心跳超过 180s、杀原 Pod、换连、同轮恢复、丢配置通知和四终态。既有 [#568 离线验证][P长时]不能折算现场时长。
3. **T08**。按 [分项取证][O期限] 在隔离 A/B 依次用 259200、300、撤回覆盖后的 259200 秒，历史样本到期值不变。热端到期前 200、已验副本离线可读，冷端不预取，自然到期首次 GET 410，无权前后均 404。另测前 1ms 与等号、超窗、清理及冷取头像。入口、直达 A、直达 B 各发同值及异值两行 Range，逐处记原始字段、合并、请求 ID、状态、范围头与实际字节。验跨副本断流续传、1 B、50 MiB、超 1 B、并发撤权、重传幂等与配额回收。结果附件另验登记与发布两段期限。
4. **群聊独立签收**。先验主人预设、邀请者权限、旧席位失效、频道共享与空闲重置，验证开关关闭与回退。T10 在运行 2 小时后分别踢出触发人或实例再重入，另做双向屏蔽、撤权与终态竞争。旧代次拒读写，未完成不得新增回复，已完成保原终态。记录热点锁等待、Outbox 峰值及消退、Redis 故障降级和恢复。
5. **回退演练**。任一门槛失败维持关闭。按 [O 回退][O回退] 暂停新写入和插件交接，保留账本与未知执行槽，切回冻结旧环境和配套客户端。隔离库、Redis 前缀、消息主题与消费组、对象和端侧存储。不得把未决 run 或扩展账本带回旧协议重放。记录版本、开关、在途清单、恢复耗时及回退前后消息计数。

[O通用]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/03-api-ws-plugin-contract.md#L8-L16
[O接口]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/03-api-ws-plugin-contract.md#L101-L117
[O帧]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/03-api-ws-plugin-contract.md#L154-L189
[O长文]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/03-api-ws-plugin-contract.md#L193-L198
[O验收]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/04-implementation-verification.md#L53-L63
[O期限]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/04-implementation-verification.md#L61-L76
[O回退]: https://github.com/huaaichat/aichatoverview/blob/62f975b592bacca58e864c5e2ee91e486d728b3b/docs/design/aichat-v2-refactor/04-implementation-verification.md#L82-L84
[S认证]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawInstances.java#L124-L159
[S实例]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawInstances.java#L34-L122
[S归属]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawInstances.java#L165-L202
[S投影]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawInstances.java#L205-L211
[S票]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L78-L123
[S就绪]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L292-L306
[S接管]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L149-L181
[SRPC]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L497-L567
[S帧]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L469-L490
[S写帧]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L321-L397
[S交接]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L92-L145
[S投递]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L41-L90
[S心跳]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L147-L175
[S状态]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L405-L433
[S查询]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L184-L240
[S结果]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L177-L182
[S终态]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L242-L332
[S广播]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L357-L385
[S发送]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/DirectRoomsController.java#L201-L241
[S幂等]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/DirectRoomsController.java#L252-L342
[S出站]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/OutboxRelayJob.java#L205-L236
[S历史]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawHistory.java#L9-L54
[S清理]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatMaintenance.java#L30-L86
[S上传]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AttachmentsController.java#L50-L154
[S下载]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AttachmentsController.java#L238-L334
[S范围]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AttachmentsController.java#L436-L456
[S错误]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatApi.java#L110-L120
[S群]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/api/GroupRoomsController.java#L108-L136
[S首帧]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/java/io/huaaichat/v2/ws/WebSocketListener.java#L174-L247
[S期限]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/resources/application.properties#L9-L11
[S唯一]: https://github.com/hua0424/HuLa-Server/blob/385a2237073fe2ce888552c869cd75c8149b039a/aichat-server-v2/src/main/resources/db/migration/V1__init_aichat_v2.sql#L157-L175
[P登录]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L298-L353
[P版本]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L217-L289
[P收据]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L793-L850
[P重连]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L371-L417
[P查回]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L442-L469
[P心跳]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L488-L512
[P执行]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L1190-L1222
[P账本]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L147-L166
[P快照]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L851-L887
[P确认]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L979-L1018
[P输入]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L1099-L1121
[P长文]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L1258-L1269
[P拒发]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L926-L935
[P频道实现]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L565-L633
[P忙]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L1064-L1073
[P传输]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L1307-L1329
[P失效]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/host.ts#L730-L759
[P隔离]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/managed.ts#L61-L83
[P观察]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/managed.ts#L258-L284
[P触发]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/protocol.ts#L47-L92
[P摘要]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/protocol.ts#L107-L126
[P历史]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/history.ts#L10-L49
[P验图]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/images.ts#L66-L113
[P卡期]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/src/question-control.ts#L42-L64
[P协商]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/mock-server.mjs#L192-L222
[P范围]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/input-range.test.mjs#L55-L146
[P配额]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/markdown-store.mjs#L10-L44
[P预览存储]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/preview-store.mjs#L1-L53
[P问答]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/question-rpc.mjs#L85-L113
[P管理实现]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/management.mjs#L43-L128
[P社交实现]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/social.mjs#L245-L294
[P群实现]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/groups.mjs#L65-L129
[P图实现]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/images.mjs#L67-L122
[P频道回执]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/test/channels.mjs#L180-L228
[P依赖]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/packages/aiclaw-host/package.json#L1-L27
[P结果附件]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-markdown-result-v1.md#L7-L48
[P预览]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-run-preview-v1.md#L7-L51
[P题卡]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-questions-v1.md#L7-L28
[P取消]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-run-cancel-v1.md#L3-L9
[P管理]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-management-v1.md#L9-L34
[P频道]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-channels-v1.md#L7-L34
[P群组]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-groups-v1.md#L7-L46
[P多图]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-images-v1.md#L21-L35
[P社交]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-mock-social-v1.md#L44-L65
[P长时]: https://github.com/hua0424/aichat-plugins/blob/f5ffda4e926868be2e2592815731c5ceb7bd67fb/docs/aiclaw-host-long-run.md#L1-L10
[H类型]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/core/types.ts#L26-L80
[H帧]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/platform/contracts/ws.ts#L37-L62
[H分发]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/core/stores/session.ts#L147-L181
[H好友]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/components/V2ContactsPane.vue#L346-L359
[H群]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/components/V2RoomSettingsPanel.vue#L180-L196
[H气泡]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/components/V2ChatPane.vue#L103-L134
[H预览]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/components/V2ChatPane.vue#L639-L685
[H网页]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/platform/web/webHttpPort.ts#L49-L103
[H缓存]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/platform/web/webFilePort.ts#L278-L329
[H摘要]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/platform/web/webFilePort.ts#L382-L428
[H哈希]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src/v2/platform/web/webFilePort.ts#L88-L97
[H本地]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src-tauri/src/v2/file.rs#L571-L600
[H校验]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src-tauri/src/v2/file.rs#L745-L790
[H原生]: https://github.com/hua0424/HuLa/blob/075ece7151ec1a9b2749cff51407a30b74d3b6e8/src-tauri/src/v2/http.rs#L63-L80
