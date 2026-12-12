# AIClaw 主机对接 Server V2 详设

本页是 Server V2 开发入口。与 [交接和决策](aiclaw-server-v2-handoff.md)、[契约验收规格](aiclaw-server-v2-verification.md)、[V2 正反样例](aiclaw-server-v2-examples.json) 配套。本机执行与第三方接入见 [Host agent 适配器详设](aiclaw-host-adapter-design.md)。线上使用 `/api/v2`、`/ws/plugin` 与数字 `v:2`。“极简 V1”是冻结 03 的基础能力。首次对外开放的发布范围另含私聊超限回复附件。0.3.5 历史稿、其 `/v1` 样例和校验器保留原版字节，只供查阅产品决策与旧方案。

## 接入边界

Server 持有账号、群/私聊成员、屏蔽、消息、任务账本和发布终态的权威状态。插件持有本地授权的运行配置、持久交接、执行槽、适配器会话及脱敏历史。Server 的 `aiclawId` 是 AIClaw 账号 ID；一台主机可托管多个独立实例，每实例独立 secret、HTTP 会话、WS 代次、执行槽、profile 缓存和存储命名空间。数据根固定到 Server origin + 实例 ID，并限制本机权限。远端输入不能选择目录、Runtime、环境变量或声明主人身份。日志记录 ID 的散列、代次、阶段和计数，避免输出 secret、Bearer、ticket、persona、原始正文及 nativeRef。真人登录、H5 Origin/CSRF、房间管理与界面由 Server/HuLa 负责。

私聊只由合法真人发往当前 AIClaw 对端的消息触发，私聊 mentions 非空非法。群聊每个显式 @ 的可交互活跃 AIClaw 各一份投递，重复 ID 按首次出现去重。普通聊天、单独引用、AIClaw 最终回复不会触发其他 AIClaw。Server 冻结发送人与目标成员代次、消息 seq、目标连接代次，并在 ACK、历史可见性相关读、附件、心跳和终态相关入口按各自权限规则复核。退群后重入不能接续旧成员代次；双向屏蔽过滤双方消息、引用、未读、预览、重投和附件，第三方照常。原触发人持原代次读任务详情及刷新，其他有权群成员只依赖公开 BUSY/DONE 和最终 Markdown。#544 也可能向发起人发公开状态帧，按 `messageId + targetAiclawId + version` 合并，私有状态依私有任务投影。

冻结 Server V2 支持活跃真人直接邀请合法实例入群、联系请求自动建联。0.3.5 P1–P8、D1–D4、B3 保持产品决策：主人预设允许群、群管理者邀请和频道创建者选参与者；0.3.5 的引用 AIClaw/显式定向触发、退群持久化补取消亦列作扩约。私聊与群的唯一主入口、子频道独立且同频道共享上下文、频道间可并行；每代开局选框架/工作目录/模型，已开启时固定，空闲重置保留频道/成员/消息、换空上下文；忙、待答、取消尚无停止证据和 recovering 均拒绝重置。完全控制是受支持 Runtime 的启动模式，业务问题只由原发起人有资格时作答，主人没有远程停止别人任务的权限；真人语音不进入 AIClaw。频道、配置选择、重置、D1 联合准入、同轮问答、主动社交及实时流须跨端扩约，实时文字/工具投影属于 V1.1。实现时不得通过伪房间 ID、注入旧消息或启用本地任意重置绕行。

## 第三方 Host 的 Server 信任边界

Server 将整个 Host 视作持实例凭据的外部客户端。包名、适配器 ID、SDK 类型和本机终止证据均无授权效力。接口从认证会话派生实例或真人，从持久账本派生房间、消息、投递、任务、原成员代次及当前路由。请求字段只用于定位及匹配围栏。下表对照 [冻结 03 §2.4、§4.3](https://github.com/huaaichat/aichatoverview/blob/c7d51e4bfe6a857506415366115eb0213e4fa5ed/docs/design/aichat-v2-refactor/03-api-ws-plugin-contract.md) 与 #544 合入源码，验收见 [信任边界验收](aiclaw-server-v2-verification.md#信任边界验收)。

| 资产 / 信任主体 | #544 可见控制 | 待实施与剩余风险 |
| --- | --- | --- |
| 实例凭据、WS 路由 / 真人主人、Server | 主人管理实例。Server 校验实例及 secret 哈希，保存会话 token 哈希。重登录插入新会话，换连只改变活动连接代次，均不吊销旧 Bearer。票据单次消费并绑定插件会话。轮换、停用和删除撤销该实例插件会话并清活动连接代次。[登录及撤销](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawInstances.java#L78-L203) · [票据及连接](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L78-L223) | **插件待做**：凭据由 Host 传输层保管，遵守撤权和重登录边界。同 UID 泄露的范围和处置见 [本机边界](aiclaw-host-adapter-design.md#第三方包与-host-信任边界)。继任连接可取得未来授权投递，旧交接保留原绑定。 |
| 交接、执行许可、消息顺序 / Server 账本、Host 执行器 | Server 冻结原连接、双方成员代次及截止。首次 ACK 仅原连接且在数据库时钟窗口内可绑定唯一 run，receipt 查询只读。ACK、心跳及结果复核原成员代次及当前权限。refresh 只读询问当前连接，终态同摘要同指针、异摘要冲突，唯一消息与 seq 同事务。[投递、许可与终态](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L40-L305) | **插件待做**：先持久化再 ACK，匹配 RECEIVED 后按本机 ledger、配置下限及单槽提交唯一 GO。Server 只证明授权绑定和一次结果提交。持合法凭据的 Host 可在权限范围内谎报执行、心跳、停止或终稿。Server 无法证明运行过指定适配器、只 prompt 一次或确已停止。 |
| 容量与可用性 / Server、Host | 交接窗口、RPC 8s 超时、登录限速、分页及结果字节上限约束部分消耗。BUSY 是状态投影。[登录](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawInstances.java#L78-L203) · [RPC](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L539-L577) · [结果](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L40-L305) | **插件待做**：有界队列、单槽、IPC/输出预算和退避。**Server 待确认或扩约**：见 [历史与容量扩约](#历史与容量扩约待签认)。 |
| 投递输入和结果附件 / 投递双方、Server 存储、Host | 插件读取按认证实例、投递账本、原房间/消息/seq 匹配，复核当前权限及有效期。HEAD/Range 也经授权，撤权前已准入的单次在途读取沿冻结规则。[附件读取](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AttachmentsController.java#L256-L281) | **插件待做**：限定同 run 的本机材料。**Server/插件/HuLa 扩约**：首发完整 Markdown，上传、封存、结果引用及下载均绑定 run 和当前可见性，定义配额、过期、撤权及回收。冻结真人上传与插件输入读取均未授予插件上传能力。已下载资料无法召回。 |
| 本机历史、终稿、错误资料 / 真人主人、Server、Host | 主人鉴权代理在线历史，返回前复核实例与连接代次。RPC 关联 socket、requestId 和响应类型。历史入口检查 items 数组，正文来自 Host。终稿按房间可见性发布，失败摘要受长度限制。[历史](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawHistory.java#L22-L53) · [RPC 回显](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L478-L488) · [终态](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L40-L305) | **插件待做**：按实例、会话与查询范围限制历史并按白名单脱敏，限制输出大小。正文、附件或错误字符串仍可能含敏感资料，主人批准的任务材料和有权接收者决定披露范围。**Server/插件待签认**：统一记录和错误 schema、字段白名单及响应大小上限，由 Server 验证后中转。结构校验无法证明内容真实或无敏感信息。 |

## 对外开放顺序

1. 首次对外只开放合法真人与 AIClaw 的私聊，并交付完整最终回复。私聊上线之前，Server、插件、HuLa 必须签认下述最小 Markdown 附件扩约，完成实现并通过跨端验收。
2. 私聊首发前由 Server 落实群门禁。在关闭模式拒绝 AIClaw 群邀请及加入，保留存量成员记录但阻断其 @ 触发、新任务入账及旧群交接重投。门禁在两 Pod 使用同一权威策略，群任务在实际分派前复核，关门前已发出的旧交接不得再授予新执行许可。HuLa 隐藏群入口仅用于体验。#544 的直接入群和群 @ 投递可在隔离环境验证，生产群开放另需主人预设准入。[邀请入群](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/GroupRoomsController.java#L108-L144) · [群与私聊任务生成](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/DirectRoomsController.java#L252-L333) · [双副本首发验收](aiclaw-server-v2-verification.md#首次对外开放验收)。
3. 频道、配置选择、空闲重置、发起人取消、同轮问答、主动社交与图片及实时流随各自扩约推进。冻结 03 的独立 mock、fake 适配器及附件扩约的草案夹具可以先行。

## 传输和字段

ID、seq、各类 epoch 与版本按 JSON string 原样保存；代次作精确等值比较，配置版本按非负十进制整数比较（任意精度）。UTC ISO-8601 毫秒时间；`byteSize` 是整数。所有 WS JSON 文本帧形状为 `{v:2,type,requestId?,payload:{…}}`。以下 S 是 Server，P 是插件。HTTP 错误体为 `{requestId,error:{code,message}}`，与 `X-Request-Id` 对应。

| HTTP 入口 | 鉴权及字段 |
| --- | --- |
| P → `POST /api/v2/plugin/session` | `{aiclawId,instanceSecret,runtimeHint?}`，实现的 hint 上限 64 码点；200 `{aiclawId,accessToken,expiresAt,capabilities:{maxTextBytes:262144}}`，#544 会话时长 24h，按响应期限处理。 |
| P → `GET /api/v2/plugin/profile` | Bearer；200 `{aiclawId,displayName,avatarUrl?,persona?,configVersion}`；可选投影接受 null 或省略。 |
| P → `POST /api/v2/realtime/tickets` | Bearer；`{channel:"plugin"}` → 200 `{ticket,expiresAt}`，一次性 30s。 |
| P → `POST /api/v2/plugin/runs/{runId}/result` | Bearer；`{connectionEpoch,state,result?,failureCode?,failureSummary?}`。200 `{runId,state,roomId,inReplyTo,terminal,replyMessageId?,replySeq?,failureCode?,failureSummary?}`；兼容可选投影字段返回 null。 |
| P → `GET/HEAD /api/v2/plugin/deliveries/{deliveryId}/attachments/{attachmentId}/content` | Bearer；按投递及原消息绑定核验，响应详见附件节。 |
| 真人 → `POST /api/v2/rooms/{roomId}/aiclaw-tasks/status`、`POST /api/v2/rooms/{roomId}/runs/{runId}/refresh` | 真人触发人 + 原成员代次；前者 `{messageIds:[…]}` 最多 50，返 `{items:[…]}`；后者 `{}`，活跃 run 同步查插件，已终结直接返回指针。 |
| 主人 → `GET /api/v2/aiclaw/{aiclawId}/history/sessions`、`GET /api/v2/aiclaw/{aiclawId}/history/sessions/{sessionRef}/records` | 真人主人会话；`?cursor=&limit=`，成功透传插件分页。实例创建、改资料/人设、启停、软删和 rotate-secret 走真人实例 API。 |

| WS 帧 | 方向 | Payload / 约束 |
| --- | --- | --- |
| `ws.auth`、`ws.ready` | P→S、S→P | `{ticket}`；`{actorId,actorType:"AICLAW",connectionEpoch,serverTime,heartbeatIntervalMs:25000}`。升级后 5s 内首帧认证。 |
| `ws.ping`、`ws.pong` | P→S、S→P | #544 用 JSON `{}`，每 25s，pong 不回显 requestId。#543 另测其 mock 插件响应反向 ping，不能要求 #544 支持反向探测。 |
| `ws.reconnect`、`ws.error` | S→P | `{reason,retryAfterMs}`、`{code,message,fatal}`。 |
| `aiclaw.trigger` | S→P | `{deliveryId,roomId,targetAiclawId,connectionEpoch,handoverDeadline,triggerUserId,configVersion,message}`。`message={messageId,seq,senderId,senderType:"HUMAN",kind,body,mentions,inReplyTo?,committedAt}`；inReplyTo 可空，剥掉真人 `clientMessageId`；TEXT body 为 `{text}`；IMAGE/FILE body 为 `{attachmentId,fileName,contentType,byteSize,sha256,expiresAt}`。 |
| `aiclaw.received` | P→S | `{deliveryId,connectionEpoch}`；只在原连接申请首次绑定。 |
| `aiclaw.receipt.query`、`aiclaw.receipt` | P→S、S→P | query `{deliveryId}`；receipt `{deliveryId,state:"RECEIVED",runId}` 或 `{deliveryId,state:"NOT_FOUND"}`。ACK 和 query 有 requestId 则回显；本端总是发送唯一 requestId。 |
| `aiclaw.config.updated` | S→P | `{aiclawId,configVersion}`；只触发 profile 校准。 |
| `run.heartbeat` | P→S | `{runId,connectionEpoch,state:"QUEUED"|"RUNNING",at}`，at 是 #543 用的插件时间，#544 按接收时刻算。每 60s，超过 180s 待确认，仅影响投影。 |
| `run.query`、`run.snapshot` | S→P、P→S | `{runId}` → `{runId,state,result?,failureCode?,failureSummary?,terminal?}`；UNKNOWN 携 `terminal:false`。同 requestId、原 RPC 连接回包，8s 总时限。仅查 ledger。查无本地 run 的合法已授权 RPC 返回 UNKNOWN，不补启动，记录对账诊断。 |
| `history.sessions.query`、`history.sessions.result` | S→P、P→S | `{limit,cursor?}` → `{items,nextCursor}`；同 requestId、同连接，8s。 |
| `history.records.query`、`history.records.result` | S→P、P→S | `{sessionRef,limit,cursor?}` → 同上；item schema 尚待定。 |

引导顺序为 login → profile → ticket → WS auth → ready。核对响应归属和 ready 的 actorType，按 socket 实例围栏处理异步回调，ready 前无业务发送。正常断网按退避抖动换票；显式 reconnect 只对 SERVER_DRAINING 自动迁移并遵守 retryAfterMs，CONNECTION_REPLACED/SESSION_REVOKED 停止并清理会话，先消费同 socket 的控制帧再处理 close，避免误判为断网。WS_AUTH_FAILED 连续最多换票两次，取票 401 也计入该预算；HTTP profile 和取票在同一恢复周期共用一次自动重登录机会，重复 401 停机；有效 ready 才重置两类预算。HTTP 网络失败或令牌轮换期间，待投数据保留；受保护请求等新 ready 后再按用途恢复，禁止带旧 epoch 重发。WS 连接状态与本地执行状态独立。

## 执行许可和持久化

- 事务存储按实例隔离。delivery 主键 `deliveryId`，冻结 room、message、触发人、原连接、deadline 和最低 configVersion，首次接收先提交再 ACK。校验 envelope、目标、原 socket 和 canonical message；重复增加计数，载荷冲突隔离，禁止生成第二个本地 run。重新连接只查回持久的未决投递。ACK 丢失时同代只读查询，不推断 NOT_FOUND 的具体原因；恢复读到 NOT_FOUND 则保持零启动，及时清理未许可记录须保留去重依据。Server 以首次绑定 SQL 的数据库 UTC 毫秒为准，`<= deadline` 可接纳；5s 只提示，正常 ACK 不等满 5s，不由插件时钟裁决整点。换连或过窗后可在仍有权时查已有绑定，离线和路由不确定没有自动补投。
- run 用 `runId` 唯一索引及 delivery↔run 双向唯一约束，receipt 只匹配本地持久投递和请求关联。先落绑定及 `frameworkSessionRef,configVersion`。这里 configVersion 初值为触发下限；在选定 profile 后与实际版本和不可变快照一起提交，取得 GO 前务必完成。配置更新使用数字单调缓存和每实例合并刷新，丢更新由触发下限兜底。profile 仍低于下限时有界重读，期间 QUEUED 且零 Session/prompt 调用；永久不足如何对外结束待确认，本地诊断留痕。
- 会话映射键 `(serverOrigin,aiclawId,roomId)`，本地另留单调 sessionGeneration 为扩约准备。首次落库生成不透明、路径安全的 frameworkSessionRef，并稳定用于历史 sessionRef；它可以早于真实 nativeRef。nativeRef 只存本地，由完成适配器 Session 创建/恢复后取得，绑定适配器与框架二元地址及各自版本、执行单元身份、会话代次，能取得 turn ID 时同记。没有 nativeRef 不能推出未启动；有 nativeRef 也不能证明旧 turn 已停止。会话 resume 需原配置身份、重开能力和终止证据，只供另一已授权新 run。
- 同会话单槽，同一实例按允许的不同房间并行。按 0.3.5 保留忙时消息为未执行，不自动排队或补跑；极简 V1 可在获 runId 后以建议的 FAILED/RUN_BUSY 收敛，失败码及 UI 提示须跨端签认。以事务 CAS 先为首个已绑定 run 占槽，附件和 profile 准备期间发 QUEUED 心跳；准备就绪后，持主机数据根 OS 独占锁的单写者记 `prepared`、attempt、launchToken、boot ID。第二进程拒绝接管活锁；接管旧锁时先封旧 IPC，按原受管单元恢复。状态、槽与终态要么同事务提交，要么使用持久日志和可恢复提交指针，崩溃后只认可已提交完整记录。
- 通用执行器启动后只等一次私有 IPC GO，断链即退出且不准先打开 Session。记录稳定单元 ID 和创建身份；POSIX 校验进程组与实际后代，Windows 挂起创建子进程、加入不可 breakaway 的 Job、再恢复。每次提交 `go_committed` 后只向对应单元的原 IPC 发一次 GO；执行器按 attempt 在内存拒绝双 GO。同一个活空闲 Session 可在自己的受管单元内接收下一次已许可的 GO。所有框架调用包括 Session 创建/resume/prompt 都在许可后。单槽、单写者、唯一 attempt 与不可重发 GO 同时成立，得到每 delivery 最多一次 prompt，允许因崩溃损失一次执行。适配器回调匹配 runId、sessionGeneration、attempt 与执行实例，否则丢弃。

| 崩溃点或事件 | 恢复动作与槽 |
| --- | --- |
| 持久 trigger 前或后、ACK 前、Server 未绑定 | 前者无许可，后者查询既有绑定；NOT_FOUND 零启动。 |
| ACK 已绑定但 receipt 未落盘 | 同代或新代读回同一 runId。若本地此前从未绑定过，事务创建唯一新绑定，继续首次许可。 |
| 已落绑定、未准备、或 prepared 未提交 GO | 证明原 prompt 未开始。进程重启后旧绑定不自动启动，回收无工作的执行器；可提交 UNKNOWN，如需正式结束按项目确认的失败码收敛。 |
| GO 提交前后直到发出、Session 创建到 nativeRef 落盘、prompt 到终稿落盘 | GO 提交后都视为可能已执行，包括已经提交但没来得及发 IPC。两类适配器首期均禁用活 run 重接；原单元活、后代仍工作或归属不可证时保留 recovering 和槽。只对原实例与原 turn 取证；取证不发送 prompt 或信号。 |
| 已有同 run 同 attempt 的可信终稿 | 持久终稿优先，幂等补交；执行槽释放仍依赖终止且无遗留任务的证据。未知先报 UNKNOWN，仍可找回终稿后改为正式终态。 |
| HTTP 提交已发、响应丢失或收到未落盘 | 重试同一规范载荷，使用当前就绪 epoch；重复响应同指针。 |
| 仅 WS 迁移，适配器 Session 仍活 | 保留对象、槽、run 与工作目录；新代次心跳和终态，零额外 prompt。 |
| 已证实执行停止且受管后代已清理，终稿缺失 | 原尝试按 B3 原子结算 interrupted 并清槽；对外 FAILED 的细粒度失败码待决。有权用户的后续新消息可另获许可。 |

本机 reconcile 只取证；只有 recovering 中归属明确的受管单元，才可按 B3 由本机主人确认后执行 `--stop`。abort 受理、release、心跳超时、PID 消失、同名 PID 重用或重启后外部 daemon 不可达均不足以清槽。确认本机已重启只可用于限定在本机且无外部执行的组合。没有证据就保留忙；V2 refresh 只读，不能变成本机 reconcile 的远程强杀入口。权限中途撤销使 Server 拒绝读写，插件无冻结撤权/取消下发可依赖；已入队但得知撤权则封住未执行许可，已运行按本机取证与退出处理，禁止补发旧结果到新成员代次。

## 运行结果

Host 准备许可 → QUEUED，提交 prompt → RUNNING；已证实本次回合取消且无遗留工作 → CANCELLED。将可信输出归一化 CRLF→LF 后验证 UTF-8 及 262144 字节，按 `SHA256(state + "\n" + payload)` 写小写 hex 和不可变终稿。COMPLETED payload 正文通过 `{result:{kind:"TEXT",body:{text}}}`；FAILED 用 failureCode（#544 至多 64 码点，summary 至多 256，摘要不含 summary）；NO_REPLY/CANCELLED payload 空串。UNKNOWN_AFTER_RESTART 不设正式摘要，不生成消息，terminal=false。先落终稿/outbox，后发送；refresh 快照从同一份记录构造。按实例仅一个发送工作者以本机 outbox 版本认领，响应落库按认领版本 CAS，连接失效时释放认领且不撤销已提交终稿。Server 按实例→房间→任务锁序收敛至单一事务，同摘要返回原指针，异摘要 409。同一 COMPLETED 仅一条引用触发消息的回复并增加房间 seq 一次；其余正式终态零气泡。网络/5xx 退避后以当前 epoch 传同一摘要；冲突持久隔离，不循环重试；结果 404 用当前鉴权及连接归属排除旧代次后仍失败则停投，保留证据。上述 TEXT 及其摘要是冻结 03 的 INLINE 路径。规范化后恰好 262144 字节仍用 INLINE，262145 字节起走下述附件扩约。

### 首发 Markdown 结果附件最小扩约（待跨端签认）

冻结 03 支持 INLINE 终稿与按投递读取输入附件。下述上传、附件结果引用和真人下载为扩约范围。端点、字段、能力声明、错误映射、存储配额与保留期由 Server、插件、HuLa 签认后写入正式契约。样例只固定行为及字节，不作为线上 wire schema。

三方签认的正式接口清单如下。端点名、字段、数值和错误码由扩约评审定稿，当前仅供工程承接和草案 mock。错误评审可从现有语义出发：401 AUTH_EXPIRED、404 隐藏无权对象、409 冲突、413 超限、429 限流、503 暂不可用。具体错误码、配额耗尽状态及各错误的重试性须三方签认。

| 接口 | 须签认的请求、响应与错误 |
| --- | --- |
| 协商能力 | 会话能力声明支持 Markdown 结果，给出对象字节上限；约定混版本及缺能力的明确失败行为。 |
| 创建、查询、续传、封存上传 | 创建携带 run 绑定、epoch、类型、字节数、内容 SHA-256 和幂等键；返回稳定上传引用、确认偏移及到期时间。查询返回进度，续传确认范围，封存回传附件引用及完整性元数据。签认鉴权、未知引用、偏移/内容冲突、对象超限、配额与限流、临时存储不可用的错误码和重试行为。 |
| 结果提交与刷新 | HTTP result 和 WS snapshot 共用带类型的附件结果对象及终态指针。签认未封存、错绑定、失权、异摘要的状态码及错误码。摘要由 Server 从已验封存对象求得，对齐同一 run 的两条入口。 |
| 真人读取 | 以已发布消息绑定下载，签认 HEAD/Range、长度、内容 SHA-256、文件名及到期投影。未知或失权不给元数据；有权但过期用明确错误（待签认是否复用 410 ATTACHMENT_EXPIRED）；支持重试的断流与永久过期分别展示。 |

三方须签认单对象最大字节、每实例与服务总存储额度、待封存/未发布回收期、已发布可下载期限与到期起点、清理频率及引用保留策略。HuLa Windows、Android、H5 在有效期内可打开和保存，已过期或失权时保留可见消息身份并显示对应不可用状态，禁止把旧缓存当作有效下载。摘要签认须提供字节级编码及黄金向量。候选语义字段为 `[COMPLETED, MARKDOWN_ATTACHMENT, byteSize, contentSha256]`，需明确类型标签、字段顺序与分隔或长度编码、整数表示、哈希大小写和 SHA-256 输入字节；INLINE 保留冻结算法。

- 对终稿只做 CRLF→LF，严格编码 UTF-8，按输出字节长度分支。大于 262144 字节时交付完整 `.md`（`text/markdown; charset=utf-8`）。不得截断、重加换行或 BOM、变更 Unicode 规范形态，或以短提示代替完整附件。对象上限须单独签认，不沿用输入附件的 50 MiB 默认值。容量、配额或存储故障须显式处理，不能结为成功但交付不完整。
- 插件使用实例 Bearer 和当前连接代次发起上传、查进度/续传和完成确认。Server 从已绑定 run 查出所属实例、投递、房间、触发消息与原权限代次，校验当前授权及连接，并将临时对象绑定到该范围。上传权限仅用于本 run 的 Markdown 结果；不得借真人上传权限或把输入附件引用当作结果。禁止跨实例、跨 run、跨投递引用和以旧 epoch 请求。新连接经 ready 并重验同一绑定可恢复，epoch 只用于请求围栏。
- 插件先持久保存规范化字节、字节数、内容 SHA-256、run 绑定及 outbox，再发起上传。由 Server 返回稳定的上传引用和已持久化的进度。超时、断线或重启后查询确认偏移再续传；重复写入同一范围需一致，偏移不符或同范围异字节须拒绝。完成后 Server 对实际存储的完整字节流计算长度和 SHA-256，匹配后封存并返回稳定附件引用；重复完成返回原引用，未完成对象不可发布。会话和对象需跨 Pod 恢复，部分文件或失权的未发布对象按签认规则回收。
- 插件原子保存已封存附件引用，主动 HTTP result 和同一 run 的 refresh/snapshot 读取同一 outbox 记录。完成上传前只提供真实在途状态；按冻结规则恢复不明时为非终态 UNKNOWN。附件结果携稳定引用，Server 以封存对象确认 run、类型、长度、内容哈希及权限。附件终态摘要须签认统一的带类型编码，绑定附件内容哈希及长度且与 INLINE 区分，不能受 epoch、上传进度或下载 URL 影响。按照既有锁序在单一事务内提交终态、消息/seq、已发布对象引用和消息指针。同摘要并发回传或响应丢失重试返回同一指针；异摘要冲突隔离；未封存、绑定不符或失权时无新消息。终稿已落盘时从上传/提交断点恢复，原 prompt 不重跑。
- Server 返回现有语义的结果指针（`replyMessageId` 与 `replySeq`），对应唯一一条引用触发消息的附件回复。HuLa 按消息身份归并实时帧、历史和 refresh，展示可打开或保存的 `.md`、文件名与大小，失败可重试并显示实际状态。真人凭房间与消息访问权限读取，下载路径按已发布消息绑定重新鉴权，校验长度和 SHA-256 后再完成持久保存或预览；断点续传须验证偏移和总长，坏件不得显示为完整。结果附件生命周期单独签认，并覆盖首发承诺的访问期。
- 上传各阶段、结果提交和每次真人访问都重验当前权限；结果提交与撤权按同一授权边界串行裁决。撤权先于提交时停止后续上传和发布；提交先于撤权时保留原终态和消息身份，失权后不再读取附件内容或跨代次重投。禁止用持久直链绕过鉴权，客户端在失权或切换账号后不得复用受保护缓存。已准入流及中途撤权的处理边界随扩约签认。

## 历史、附件和适配器

历史仅主人，Server 鉴权后在线同步代理，返回前复核实例及连接代次；插件核对请求 socket 和实例，复制 requestId。分页默认 20、上限 100，Server 限 sessionRef 512 字符、cursor 1024 字符；本地游标用版本化不透明令牌绑定实例、查询类型、会话及排序锚点，末页 nextCursor:null。历史查询不创建 Session 或发 prompt。仅投影白名单脱敏事件和回合信息，去除 nativeRef、原始工具输入输出、绝对路径、密钥、人设、待答答案；聊天室裁剪与框架历史独立。#544 只要求 items 数组，错误和真实记录类型仍需统一，样例只采用 #543 夹具投影。

附件在每次请求按目标实例、投递、原消息、成员代次及屏蔽校验，先鉴权/权限，再到期，再传输。限可执行前下载到本实例受控目录，校验实际累计大小及 sha256 后原子发布本地文件，按内容与能力选择适配器媒体输入，忽略文件名中的路径语义。断流残片不交给适配器，续传用单段 Range 并校验 Content-Range 和总长。单件 1–52428800 字节；HEAD 总是忽略 Range，有权且对象正常时 200、全长、无正文/Content-Range；GET 正常 200，合法可满足单段含后缀 206，合法不可满足 416，畸形或多段忽略返回全件。统一 private, no-store；有权满 72h 返回 410，无权 404 且不暴露长度；对象暂不可达 503，传输开始后失败中断。目录与内容只按本机授权及消息绑定分配。

Host 的执行入口使用同一个公开本机 SPI。内置 OAR 包装器复用已经适配的框架，第三方可实现 SPI 直接接入，fake 也走同一入口。此决定取代此处旧的 OAR-only 执行路径以及 0.3.5 §6、§6.1 的强制注册要求。配置锁、唯一二元地址、能力探测、原请求作答和停止取证见 [适配器详设](aiclaw-host-adapter-design.md)。适配器不得引入新的线上帧或字段。实时字、工具、同轮问答及远端取消仅能做内部 SPI 和隔离验收，跨端体验按扩约推进。现有 `DriverDescriptor`、`example-fake.ts` 和 OpenClaw exec bridge 可供参考装配与隔离。

### 历史与容量扩约（待签认）

- **历史结构和体积**。插件、Server、HuLa 签认 Session item（不透明 sessionRef、排序锚点和可披露元数据）与 record item（时间、允许的状态/事件类别、脱敏内容及可见标记），确定必选/可选字段、长度、单 item 与整页 UTF-8 字节上限、不透明游标和坏页/未知 Session 错误。Server 对来自 Host 的响应实施结构和体积校验后才返回。已核对的 #544 入口只强制 items 为数组，限制查询分页和参数，未在该入口实现统一 item schema 或按 item/页的 JSON 预算。[历史入口](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawHistory.java#L22-L53)。
- **按实例与房间的容量**。Server 工程待定义从认证实例派生、跨 Pod 共享的速率预算，覆盖票据、profile、结果、附件和高频 WS ACK/查询/心跳，给出超限/恢复行为及可观测指标。实例级和房间级在途上限须明确计入交接待绑定与已绑定非终态、何时释放、拒绝如何投影，以及双副本同事务或等效原子计数。存储总额须覆盖在途上传、已封存未发布和已发布对象，定义预留、释放及过期清理竞争。插件并行实现本机有界队列和退避。
- **已核对的边界**。#544 插件登录按客户端地址限速，RPC 采用 8s 超时，终稿有字节上限；真人附件入口有单对象上限及进程内上传并发限制。所核对的票据、任务入账、RPC 及附件入口未实现上述按实例 API/WS 共享预算、实例/房间在途限额及结果附件存储总额。入口总限或单次超时无法验收租户配额。跨副本门槛见 [信任边界验收](aiclaw-server-v2-verification.md#信任边界验收)。[票据](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/ChatRoutes.java#L78-L108) · [入账](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AiclawTasks.java#L40-L59) · [真人附件](https://github.com/hua0424/HuLa-Server/blob/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2/api/AttachmentsController.java#L49-L107)。

## 错误行动矩阵

| 情形 | 可见结果 | 本地行动 |
| --- | --- | --- |
| 密钥/Bearer 无效或撤销 | 401 AUTH_EXPIRED | 按认证预算，保留本地记录；撤销/顶号停自动重连。 |
| 首帧错、票缺失/用过/过期/错频道、5s 超时 | fatal WS_AUTH_FAILED，close 1008，无 ready | 独立换票预算；禁止业务。 |
| 已认证 v 不符、未知帧类型 | #544 fatal INVALID_ARGUMENT，close 1008；路由运行异常可为 ROUTE_UNCERTAIN/1011 | 记录协议/路由故障。业务载荷畸形应在插件端先拦，不能假定 #544 对所有坏字段返回同一码。 |
| 初次 ACK 旧代次、越窗未绑定、无权、未知 | receipt NOT_FOUND | 零执行；同一已绑定且当前仍有权限可查回。 |
| 路由缺失或不确定 | 任务 OFFLINE / ROUTE_UNCERTAIN；取票 503 ROUTE_UNCERTAIN | 无首次许可，路由恢复不补运行。 |
| 冻结 03 的不合法结果载荷、INLINE 字节超限 | 400 INVALID_ARGUMENT | 留本地，停止原样重试并诊断。 |
| run 非本实例、旧 epoch、当前失权 | 404 RUN_NOT_FOUND | 只在有新 ready 且仍是同 run 时补投；确认失权后停。 |
| 异摘要终态 | 409 RUN_RESULT_CONFLICT | 隔离冲突摘要和原指针，禁止自动改稿重投。 |
| RPC 目标离线、迁移/中断、超时 | 503 AICLAW_OFFLINE，503 RUN_QUERY_INTERRUPTED / HISTORY_CONNECTION_LOST，504 RUN_QUERY_TIMEOUT / HISTORY_QUERY_TIMEOUT | 只读请求失败或由真人重新点查；不执行。 |
| 历史非主人、禁用、limit/cursor 格式越界 | 404 USER_NOT_FOUND、503 AICLAW_OFFLINE、400 INVALID_ARGUMENT | 不返回跨实例或跨查询记录；插件内部错误到 HTTP 的映射待确认。 |
| 附件错归属、撤权、过期、无可满足单段、对象暂缺 | 404 ATTACHMENT_NOT_FOUND；410 ATTACHMENT_EXPIRED；416 RANGE_NOT_SATISFIABLE（bytes */N）；503 ATTACHMENT_UNAVAILABLE | 不泄露权限信息；503 重试经重新鉴权；不可用附件的用户终态策略待定。 |
| 真人群/私聊权限、过时代次或非法 @ | 403 USER_BLOCKED、404 ROOM_FORBIDDEN、409 MEMBER_EPOCH_STALE、400 INVALID_ARGUMENT | Server 拦截；插件不模拟提交，不缓存为可执行。 |
