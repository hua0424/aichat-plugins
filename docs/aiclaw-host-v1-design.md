# AIClaw 主机服务 v1 详细设计

二审后修订稿 0.3.5 · 2026-12-09 · 项目 aichat-plugins · D1–D4 已确认。B3 已决定采用 Orca 的处理：状态不明时保留执行槽，重新取证。跨端契约待评审，真实框架能力待实测。

**目标场景。** 主人在 aichat 里给自己的电脑新建一个 AIClaw。频道创建者从已入群的身份中选择它加入“启动优化”频道，小李选工作目录和模型，发一张截图。小王能看到小宇逐步回复、调用工具；小宇问“先分析冷启动还是热启动？”，小李选“冷启动”，小宇在同一轮继续分析。与此同时，另一个频道继续使用另一套配置。主人退出管理界面不影响以上过程。整个场景可用模拟 server 独立验收。

**阅读顺序。** [评审交接和决策表](aiclaw-host-v1-review-handoff.md)列出凛姐提出的问题、产品决策及其验收条件。§1 是已确认规则；§2–§10 是开发基线草案。§5.4 的示例、§6.2 的题卡及 §7 的投影使用同一份[核心契约样例](aiclaw-host-v1-contract.json)。D1–D4 分别确定群准入、远程停止、OpenCode 首发问答体验和真人语音边界。

## 1. 已确认的产品规则

| 编号 | 必须满足的行为 |
|---|---|
| P1 | 所有接入的 agent 都以完全控制（always/full access）运行，命令和工具由 agent 直接执行。主人负责管理；agent 在回复过程中需要业务信息或方案选择时，由发起本次运行的对话用户答复。设备主人没有远程停止他人任务的特权（D2）。 |
| P2 | 私聊和群聊各有唯一主会话入口。每个子频道有独立会话。同一 AIClaw 的会话按房间/频道共享；两个人在同一频道对它说话，延续同一上下文。一个人的两个频道可同时运行。 |
| P3 | 主人预设 AIClaw 可加入的群（D1），群管理者邀请入群后，频道创建者从该群的成员中选择参与者和 AIClaw。私聊双方可以在不同频道直接切换。社交消息、频道成员、邀请、群可见性由 aichat server 维护。 |
| P4 | 主会话和子频道均可在会话开始前选择框架、工作目录、模型。会话一旦开始，框架固定。另开频道可用其他框架；空闲时重置也可重新选配置。 |
| P5 | 正在生成、执行工具、等待回答、取消尚未完成等情况一律拒绝重置。崩溃后无法确认旧任务已停时也拒绝重置；本机和远程均无强制解锁入口。拒绝时保留原状态。成功重置保留频道、成员、历史消息，下一次执行使用空上下文。 |
| P6 | AIClaw 是稳定的社交身份，可以找朋友、参与群聊、主动发消息，首版收发文字和图片。语音仅限真人之间（D4），即使框架能处理音频也不向 AIClaw 提供语音。普通用户无需接触主机凭据或终端。 |
| P7 | 首版保障核心管理、通讯体验和独立测试。高级安全策略、内容审核和审计后台以后规划。本版仍须校验设备身份、频道成员和决策归属，这影响消息是否投给正确的人。 |
| P8 | OpenCode 优先验证原任务暂停等用户回答；若只能在用户回复新消息后接着聊，同一会话上下文经实测可续接、界面明确标注后即可首发（D3）。 |

## 2. 架构与职责

~~~text
客户端 ── 房间/频道/管理界面 ── aichat server（开发期可替换为 mock server）
                                   ▲                   ▲
                         WSS：命令、回执、事件       HTTPS：附件、社交 API
                                   │                   │
用户主机                      AIClaw host ─────────────┘
                               ├─ 主机目录、配对身份、CLI 探测
                               ├─ 会话状态、命令收据、待投递事件
                               └─ OAR 接入层 ── OAR 注册表 ── 内置 / 社区 Runtime ── agent
~~~

| 部件 | 持有的数据与接口 | 交付边界 |
|---|---|---|
| 客户端 | 房间和频道视图、可选配置、消息草稿、待答卡片、流式消息投影 | 发意图和业务标识；收到主机接受、拒绝、终态后更新 UI。重新进入频道可从 server 取快照。 |
| aichat server | 账户、好友、AIClaw 的社交身份、主机归属、房间及成员、消息历史、配对令牌、命令投递、事件归档与投影 | 仲裁社交访问；签发一个 AIClaw 对应的主机绑定；按频道分发；以已提交的主机事件更新运行视图。开发期用同契约 mock 替代。 |
| 用户主机 host | 框架安装、可用目录、本地凭据、会话当前代次、原生会话句柄、运行状态、待答项、发件箱 | 主动连 server。命令是否开始执行、是否能重置，由主机本地事务决定；凭据和原生会话 ID 留在主机。 |
| OAR 接入层 | 将 OAR Session 的语义事件与能力统一投影到 aichat，管理同代执行句柄 | agent 专用协议归 OAR Runtime；host 的社交、待答归属和重连逻辑在各框架间复用。 |

**现仓过渡。** 新建 packages/host 与独立协议入口；旧 packages/node、packages/claw 和原 #307/#308 入口继续跑现有回归，两条路径分别发布、显式选择。本轮设计允许新协议从零定义，不迁移用户数据或删除旧入口。旧服务下线是单独的发布动作。[仓库说明](../README.md)

**实现布局建议。** 沿用 TypeScript 工作区。host 内先按 transport、sessions、storage、agents、social、cli 分目录；把协议 JSON Schema 与 TS 类型放一个共享模块；模拟 server 和 agent 放测试目录。首版对外提供一个可安装的主机 CLI 和一份基于 OAR Runtime 的注册与测试说明，模块边界不要求各自部署或各发一个 npm 包。

## 3. 身份与存储模型

**寻址。** 以下 ID 均当作区分大小写的不透明字符串。数据按租户或 server 实例隔离。server 为每个房间生成唯一主频道 ID，并发建主频道按 roomId 唯一约束收敛。主频道和子频道均走同一条处理路径。房间配置唯一默认 AIClaw；主频道将未显式指定对象且应当唤醒 agent 的消息投给它。子频道可选择已加入的 AIClaw。群里有多个 AIClaw 时，每个被选中的身份有自己的一份上下文。

| 表 / 权威方 | 主键和关键字段 | 约束 |
|---|---|---|
| host、claw / server | hostId、ownerId；clawId、boundHostId、defaults、enabled、revision、allowedWorkspaceIds、allowedRuntimeIds、allowedRoomIds | 创建成功 revision=1。三个清单由主人显式设置。工作目录、框架各至少一项，创建及整份合并后的 defaults 必须属于各自清单。群清单可为空，此时仅可私聊。host 保存生效版本并校验本机安装/目录。群准入与私聊见 §4.3（D1）。 |
| room、channel、membership / server | roomId、mainChannelId；channelId、roomId、kind、createdBy；channelId、memberId | 主频道继承房间成员；群子频道为选中的群成员子集，创建者与被选 AIClaw 加入。离开群同时失去群频道访问。 |
| binding / host | bindingId、clawId、roomId、channelId、generation、configRevision、config、nativeRef、activeRunId | 唯一 (clawId,roomId,channelId)。generation 从 1 起。每代选定的 runtime、workspace、model 记为一组；nativeRef 保存已验证的原生续接信息。 |
| run / host | runId、bindingId、generation、triggerMessageId、messageDigest、actorId、status、reason、lastRunSeq、attempt、retryOfRunId、launchToken、launchPhase、executionOwner | 唯一 (bindingId,generation,triggerMessageId,attempt)，另设每 binding 非终态唯一索引。attempt 从 1 起。对同一已失败父尝试至多建一个直接后继。§5.6 定义重投和主动重试。 |
| interaction / host | interactionId、runId、actorId、kind=question、questions、status、answer、replyTarget | replyTarget 仅存本机，指向本次 OAR 原生请求或通用提问工具调用。每次请求可含多道题，只接收一份有效提交；受理、写回和运行完成分别记录。 |
| inbox / host | commandId、bodyHash、result、createdAt、expiresAt | commandId 唯一。重复命令返回原受理结果；相同 ID 换负载报冲突。 |
| outbox / host、host_cursor / server | hostId、hostSeq、eventId、body；hostId、ackedThrough | hostSeq 单调递增、跨进程重启持久。相同事件在 server 只投影一次。 |
| message、projection / server | messageId、channelId、senderId、replyTo、parts；runId、messageId、lastRunSeq | 消息归属与渲染状态由 server 持久；文本和工具增量更新同一条回复，重置仅插入时间线标记。 |

host 在本机 SQLite 事务内写配置、状态、收据、outbox；单实例和 WAL 分工见 §8。不同频道选同一真实目录时上下文隔离，文件共享。state.get / session.configure 返回 concurrentWorkspaceRunCount，为同主机同一实际目录、排除自身的活跃 run 数，只返回数量。首次选择不自动创建 worktree。

## 4. 会话、运行与交互的状态机

### 4.1 开启与重置

频道成员先读 state.get。尚无 binding 时返回虚拟 scope.generation=1、configRevision=0、activeRunId=null。configure/start 同时比较 scope.generation、expectedConfigRevision；首次显式配置或采用默认值成功时物化为 (1,1)。开始前再次改配置按版本加一；该代首次受理后 runtime、workspace、model 一起锁定，其他成员看到相同值。若原生启动失败，修好环境后按 §5.6 创建新尝试。两个写入竞争，只有先提交者成功。

reset 携带 scope.generation 及 expectedConfigRevision。事务先返回活动态 RUN_BUSY（对同一当前代），再比较配置版本；旧代始终 STALE_GENERATION。校验传入或当时默认配置后，generation 加一，configRevision=1，新代尚未启动，可继续调整。旧原生引用与当前代解绑，历史、成员和 UI 分隔线保留，原生上下文从空开始。先 reset 后到的旧 start 拒绝；先 start 后到的 reset 零副作用。缺少有效默认项时整次 reset 拒绝，旧代完整保留。

### 4.2 一次运行

| 当前状态 | 输入及条件 | 结果 |
|---|---|---|
| 空闲 | 新触发消息，能力/配置可用，空间充足 | 建 run 为 starting，设 activeRunId；发布 run.accepted。 |
| starting | 适配器已接受原生运行 | running；发布 run.started。 |
| running | 发起需要本轮答复的业务问题 | 持久化问题及回传目标，进入 waiting_input；频道显示题目，发起人可作答。普通工具运行继续报告进度。 |
| waiting_input | 合法用户作答，OAR 已写回同一待答请求 | 记 written；最后一个待答项关闭后回 running。消费确认与工具结果分别展示。若中断导致写回不明，按 §6.2 记 unknown。 |
| starting / running / waiting_input / recovering | 发起人主动停止、发起人退出频道，或待答超时 | 确认请求、关闭卡片并请求停止；已知所有者进入 cancelling，归属未明保持 recovering。run.ended 到达前仍占槽。 |
| 任一活动态 | 框架确认完成、失败或取消 | 事务提交 succeeded / failed / cancelled、关闭剩余待答项、清 activeRunId、发布 run.ended。取消与自然结束竞态以最先证实的实际终态结算。 |
| 任一活动态 | 通道丢失、进程状态暂不可证明 | 转 recovering，保留 activeRunId；重新连接/对账；明确已停止且无法续接才结算 interrupted。 |
| 任一活动态，含 recovering | 新 start / reset | RUN_BUSY，返回 activeRunId 和状态；聊天消息可保留为未执行，没有自动排队、偷偷重置或调用 stop。其他频道照常工作。 |

同一请求重投先查收据，再检查上述状态，避免“第一次成功、第二次却报忙”。工具可能并发，以 callId 跟踪生命周期。适配器回调携带 runId、generation 和本次本地执行句柄标识；已终结或过期回调丢弃，不得写到新代。工作线程卡死时独立控制面仍能报告状态。无法确认旧运行停止时保留 recovering，CLI 可重新探测/对账；本机对账只按 §6.3 处理失去归属的运行，不能在活跃运行上强制 reset。

### 4.3 路由与成员变动

私聊发给当前频道选中的 AIClaw。群聊默认通过明确 @、回复该 AIClaw、或显式发送给它来触发；普通群成员闲聊仍是社交消息。server 在消息创建时冻结收件 AIClaw、channelId、actorId 和 triggerMessageId。引用其他频道的消息不改变路由。多个明确收件者各获自己的命令和 run；AIClaw 发言默认不自动唤醒其他 AIClaw，显式定向协作才触发。自动唤醒次数按 §7 执行。

仅本轮发起人且仍是频道成员可作答。发起人换设备可继续；退出频道时 server 持久化系统取消意图。host 离线也保存该意图，重连先交换活跃 run 的 scope/actorId 与成员版本，先下发补取消、使旧卡失效，再放行用户命令。若退群恰与恢复时发出的作答竞争，以 server 持久的成员版本及命令顺序为准，重连后不重投已失去资格的旧答案。卡片截止时间按 §6.2 计算。管理端不提供停止他人任务的操作（D2）。

**群准入（D1 已定）。** 主人给 claw 配置 allowedRoomIds。群管理者按原有群规则邀请该 claw，server 校验该群在集合内；子频道创建者可以从已入群的身份里选择成员和该 claw。仅双方都在频道且目标明确时触发。直接私聊走已接受的好友关系，子频道继承私聊双方。主人可以在组建时预设，正常对话无需主人在线或逐次同意。server 是成员关系权威，host 校验设备绑定、本地 claw 配置中的群/目录/框架范围（已配对 server 提供 roomKind 与成员结论）。收紧清单后拦截后续受理，不追溯杀死已受理的 run。

## 5. Server ↔ host 协议 v1

### 5.1 配对、连接与投递

1. 主人在已登录的管理端选“添加主机”，管理端以 POST /v1/hosts/pairing-codes 和 requestId 取得一次性配对码。主机 CLI 通过 HTTPS POST /v1/hosts/pair，用配对码、deviceName、supportedProtocolMajors 换取 hostId、serverInstanceId、专用设备凭据与 wsUrl。配对码一次使用、短期有效；重复或过期返回 409 / 410 并允许重新取码。主机保存在当前 OS 用户私有配置目录。注销设备后老凭据失效。
2. host 主动连接 WSS /v1/hosts/connect。host.hello 为 type=host.hello、v=1，除这两项还含 hostId、serverInstanceId、hostInstanceId（本次 daemon 启动生成，网络重连复用）、versions、hostVersion、storeEpoch（收据库连续性标识）、outboxFirst、outboxLast；server.welcome 返回 major、connectionId、ackedThrough（信封 type=server.welcome、v=1）。设备凭据须匹配 hostId。相同实例重连以新 connectionId 封住旧连接；不同实例遇到活租约回 INSTANCE_CONFLICT，保留原连接，新实例停止自动争抢、报告 hostId，待旧租约失效方可接管。20 秒心跳，两个周期无响应则吊销旧连接租约。major 不相交返回 UNSUPPORTED_VERSION。
3. 两端以 ping/pong 检测连接，建议 20 秒心跳、连续两次超时后重连，退避 1–30 秒加抖动。主机离线时 server 报 HOST_OFFLINE；首版不默默积压新的交互命令。已投递但尚未取得回执的命令标为“结果待确认”，有效期内重连可在成员复核后重投同一 commandId。已经过期或主体已失去资格时只查收据，按 §5.5 对账。WS 断开本身不结束 agent 运行。
4. 受理回执表示已记录命令或执行了同步状态变更。执行结果由后续事件报告。主机本地事务与 server 消息投递分开，两端以收据、事件序号补偿重试。执行凭据以 hostId/AIClaw 绑定为范围，server 的用户身份取自已认证会话，忽略客户端自报的 actorId。

**重连顺序。** welcome 后 host 在同一受租约保护的连接上发 host.active(connectionId,snapshotId,activeRuns)。清单须覆盖当时全部非终态 run，包括 recovering 和 waiting_input。新 start 暂缓，outbox 可以继续顺序回放。server 在同一成员快照读取所有 scope/actor，合并持久化的退群取消意图，回 server.membership(connectionId,snapshotId,membershipRevision,cancelCommandIds)，并发出清单内的系统 run.cancel 命令。快照没有列出的历史取消也须查收据或终态证据；原受理结果未知的 start 先查收据再决定是否补取消。已撤销资格的答案停止投递。host 将每个取消意图持久化并使待答卡失效，或核实该 run 已终结，再发 host.ready 回显三项标识。server 收齐相应收据与 ready，复核期间新增的退群并按需再做一轮，才开放普通命令；发起人资格按每次实际派发复核。取消命令若已证实过期未受理且运行仍活，持久化新取消命令并重做成员屏障。断线或连接 ID 不匹配即丢弃旧轮进度，新连接重做，对同一取消命令复用收据。成员资格尚未确认的交互保持不可提交。握手拒绝使用 server.reject 帧。

### 5.2 消息结构和字段约定

UTF-8 JSON，时间均为 UTC RFC 3339。业务 ID 由拥有该资源的一侧分配；commandId、eventId 使用唯一 ID。generation、configRevision、hostSeq、runSeq 为从 1 起且不超过 JS 安全整数的值，游标 0 表示未收到事件；虚拟未配置状态和写请求的 expectedConfigRevision 可以为 0。bindingKey 是 {clawId,roomId,channelId}，scope 为该对象加 generation。actor 是已认证主体 {kind:user|system, id}，系统命令另含 reason。必填字段缺失返回 INVALID_ARGUMENT。版本协商后按该 minor 的字段集合校验；未知命令级 kind 返回 UNSUPPORTED_OPERATION，不能误认受理。

| 帧 | 必填字段（除 type、v 外） | 语义 |
|---|---|---|
| command | commandId、op、actor、issuedAt、expiresAt、payload | server → host；issuedAt 起默认 10 分钟有效。未处理且过期的命令禁止执行。 |
| result | commandId、op、status；成功时 data，异常时 error | host → server；op 须匹配原命令。accepted 按 op 校验 data，rejected 只带 error。error 含 code、message、retryable，可含 details。 |
| event | hostId、hostSeq、eventId、name、at、payload；运行事件另含 scope、runId、runSeq | host → server。会话事件带 scope；主机事件不绑定频道。服务端可对断线客户端提供同一事件生成的快照。 |
| ack | ackedThrough | server → host；只在事件和投影已持久化后确认最大的连续 hostSeq。 |
| replay.request | fromHostSeq | server → host；发现缺口后从所需序号补传。断线重握手也使用相同游标。 |

客户端 POST /v1/commands 的外形为 {commandId,op,payload}，允许的 op 为 §5.3 除 run.start 以外的九项。逐项校验角色；客户端提交 run.start 或自行填 actor、系统 reason 时直接拒绝。GET /v1/commands/{commandId} 仅返回调用方可见的 pending/accepted/rejected/unknown、data 或 error；未及时收到回执返回 HTTP 202 及查询位置。POST /v1/channels/{channelId}/messages 在 server 事务中写消息，仅对符合 §7 路由条件的请求一并写入触发投递意图，提交后 server 才能签发 run.start；host 按设备绑定、scope 与来源校验。显式重试另用 POST /v1/channels/{channelId}/messages/{messageId}/retry，规则见 §5.6。roomKind 取自 server 持久化房间，用于执行时对照 D1。

以设备读取历史时也必须附 X-AIClaw-Run-Id，server 核实该 run 的 claw 与目标频道的成员关系，并按 D4 过滤真人语音。GET /v1/channels/{channelId}/timeline?after=<cursor>&limit=50 返回 {items,nextCursor,hasMore}，limit 为 1–100。每个 item 对应频道内一次已提交的投影更新，含单调 seq；更新中的回复以相同 id 覆盖，客户端丢弃 seq 不大于已见版本的更新。items 按 seq 升序，游标不透明且绑定频道，记录最后扫描位置，空页沿用输入游标（初页可 null），跨频道游标拒绝。消息、流式回复和重置分隔三种形状见契约样例。GET /v1/runs/{runId} 返回 {runId,scope,status,lastRunSeq,replyMessageId,pendingInteractions,canAnswer}；频道成员可读，pendingInteractions 为公开的 Opened 对象数组，可同时含多张卡；canAnswer 按当前身份和有效待答项计算。管理页可显示主机汇总状态；查看某个对话的运行快照仍需频道成员身份。推送与 HTTP 用相同投影。

**重试按钮的数据来源。** 消息的 executions 按 claw 单列，保存原 generation。accepted 和 ended 必带 latestRunId、latestRunStatus。首次等待派发用 pending，执行结果未知时也保留 pending 并禁用重试；若正在重试一个已失败父运行，可以同时显示父 run 的 ID 和终态。确证从未建 run 的一项投影为 not_started。每条 reply 带 clawId、triggerMessageId、generation、runId、attempt；从第二次起必带 retryOfRunId。更新原消息行和对应回复行时，server 在同一事务推进频道游标。刷新或翻页后，客户端从原消息行取得构造 RetryBody 的值，无需依赖相邻回复或本地缓存。

非人类发起的定向社交触发使用 actor.kind=system、reason=direct_agent_message，payload 携带原 senderId、originMessageId；本次运行不指定代答人。人类发起的定向协作如能证明同一用户在目标频道有权操作，可保留 actor.kind=user。原始发送者和作答资格的判定见 §7。

### 5.3 管理、会话和运行命令表

下表“输入”为 payload 字段。config 为 {runtimeId,workspaceId,modelId}，默认项在受理前解析。完全控制是所有受支持 agent 的启动前提，用户在频道里只选择框架、目录和模型。各 OAR Runtime 按自身约定落实该启动配置，不假设各框架都有名为 always 的参数。actor 与 scope 由 server 校验、路由。

| op | 输入 | 受理结果 / 错误 |
|---|---|---|
| host.describe | hostId | 主机版本、OS、可用 runtime 列表、能力与不可用原因、workspaceId/displayName 列表。目录映射在本机配置。 |
| runtime.models | hostId、runtimeId | 可用模型 {id,label} 列表；框架无法枚举时声明 catalogMode=manual，按适配器校验显式 modelId。 |
| claw.create | hostId、clawId、displayName、defaults、allowedWorkspaceIds、allowedRuntimeIds、allowedRoomIds | 主人设置；server 预留身份 provisioning，host 校验并落本地配置后返回 revision=1、server 转 ready；失败 setup_failed，可修复再试。 |
| claw.configure | clawId、expectedRevision、patch（defaults、enabled、三个清单中的至少一项） | 同一预期版本只接受一次，整份合并后验证，持久回执 revision+1；禁用或移除选择会拒绝未来 start，现有 run 可继续/停止。server 与 host 版本未对齐时不受理依赖新配置的 start。 |
| session.configure | scope、expectedConfigRevision、config | 返回 scope、configRevision、effectiveConfig、concurrentWorkspaceRunCount。server 先筛选候选，host 再校验本机映射与 claw 清单。未授权 FORBIDDEN，已启动 SESSION_LOCKED。 |
| session.reset | scope、expectedConfigRevision、config? | 按 §4.1 返回新 scope 和 configRevision=1，发 session.reset。活动态（含等待答复和恢复）始终拒绝。 |
| run.start（仅 server） | scope、roomKind、expectedConfigRevision、triggerMessageId、parts、retryOfRunId? | 已持久化的社交消息或显式重试派生，默认由 host 定 attempt。成功回 runId、attempt、effectiveConfig；新代默认配置版本见 §4.1。 |
| run.cancel | scope、runId | 当前频道成员且为原发起人可停止自己的 run。server 可签发 membership_revoked 补取消；待答超时由 host 自行处理。人类请求由 server 和 host 各自核对 run.actorId，主人或其他成员请求停止他人的任务返回 FORBIDDEN；先校验身份再返回已有状态。 |
| interaction.answer | scope、runId、interactionId、answer | 发起人提交 answer.fields，字段定义见 §6.2。返回 recorded；写入原回传目标后发 interaction.resolved（receipt=written）。撤回或已答分别返回 INTERACTION_CLOSED 或 ALREADY_ANSWERED。 |
| state.get | bindingKey={clawId,roomId,channelId}、runId? | 返回 scope、configRevision、effectiveConfig（可 null）、activeRunId、status、concurrentWorkspaceRunCount、当前可见待答项及最后运行序号。恢复中用户点击“重新检查状态”发送含当前 runId 的 state.get，host 核对 binding 和 run 的归属后，合并同一 run 在途的探测并返回最新快照；探测超时继续显示 recovering。每次用户主动重查分配新的 commandId；网络重投同一次读取复用原 ID 和旧收据。若仍存活但无法附着，返回 recoveryEvidence=unit_alive，不能取证时返回 unverified。读请求只用 bindingKey；有代次前置条件的写请求一律用 scope.generation。 |

房间、好友和频道操作调用社交 API（§7），不要求本地主机在线才允许人类建频道。主机的模型、目录列表为空时返回可操作的原因（框架未安装、需要登录、目录丢失等）；UI 保留已创建的频道。

### 5.4 可复用的消息示例

以下是同一条运行在连接中的部分帧；省略的中间事件体现在序号间隔中。§9 的 T02/T04 使用同一组业务 ID。模拟时钟设为示例时间。payload 中的 parts 结构见 §7。

~~~json
{"type":"command","v":1,"commandId":"cmd-41","op":"run.start","issuedAt":"2026-12-09T10:00:00Z","expiresAt":"2026-12-09T10:10:00Z","actor":{"kind":"user","id":"li"},"payload":{"scope":{"clawId":"yu","roomId":"g1","channelId":"perf","generation":1},"expectedConfigRevision":1,"triggerMessageId":"msg-81","parts":[{"type":"text","text":"看一下这张启动截图"},{"type":"image","assetId":"a17","mime":"image/png"}],"roomKind":"group"}}
~~~

~~~json
{"type":"result","v":1,"commandId":"cmd-41","status":"accepted","data":{"runId":"r9","effectiveConfig":{"runtimeId":"codex","workspaceId":"plugins","modelId":"model-a"},"attempt":1},"op":"run.start"}
~~~

~~~json
{"type":"event","v":1,"hostId":"h1","hostSeq":51,"eventId":"e51","name":"interaction.opened","at":"2026-12-09T10:00:05Z","scope":{"clawId":"yu","roomId":"g1","channelId":"perf","generation":1},"runId":"r9","runSeq":6,"payload":{"interactionId":"q3","kind":"question","assigneeId":"li","questions":[{"id":"focus","type":"single","prompt":"先分析哪种启动情况？","options":[{"id":"cold","label":"冷启动"},{"id":"warm","label":"热启动"}],"required":true}],"expiresAt":"2026-12-09T10:15:05Z"}}
~~~

~~~json
{"type":"result","v":1,"commandId":"cmd-reset-busy","status":"rejected","error":{"code":"RUN_BUSY","message":"会话有活动运行","retryable":false,"details":{"activeRunId":"r9","status":"waiting_input","assigneeId":"li"}},"op":"session.reset"}
~~~

~~~json
{"type":"command","v":1,"commandId":"cmd-42","op":"interaction.answer","issuedAt":"2026-12-09T10:00:12Z","expiresAt":"2026-12-09T10:10:12Z","actor":{"kind":"user","id":"li"},"payload":{"scope":{"clawId":"yu","roomId":"g1","channelId":"perf","generation":1},"runId":"r9","interactionId":"q3","answer":{"fields":{"focus":{"choiceIds":["cold"]}}}}}
~~~

~~~json
{"type":"event","v":1,"hostId":"h1","hostSeq":57,"eventId":"e57","name":"run.ended","at":"2026-12-09T10:00:14Z","scope":{"clawId":"yu","roomId":"g1","channelId":"perf","generation":1},"runId":"r9","runSeq":12,"payload":{"status":"succeeded","replyMessageId":"reply-r9"}}
~~~

### 5.5 事件、界面与故障处理

| 事件 name | payload 主要字段 | 客户端或 server 行为 |
|---|---|---|
| run.accepted、run.started | actorId、triggerMessageId、replyMessageId、attempt；后继尝试附 retryOfRunId，started 附 effectiveConfig | accepted 创建唯一回复占位；框架实际接受后改为运行中。replyMessageId 由 runId 确定性产生，server 检查 host/claw 归属。 |
| output.text.delta、output.media | blockId、delta；或 blockId、part（仅 image） | 同一 block 追加并按序渲染。完成时收敛为可长期检索的普通频道消息。 |
| output.progress | blockId、label、summary? | 只转发框架明确提供的可展示状态或公开摘要；没有摘要就显示“处理中”。不采集隐藏推理或原始协议转储。 |
| tool.started、tool.updated、tool.ended | callId、label，阶段摘要或 outcome | 展开一张工具卡；将并发工具分开，不上送环境变量、凭据或未经筛选的原始输出。 |
| interaction.opened、interaction.resolved、interaction.closed | interactionId、kind=question、assigneeId、questions[]、expiresAt；后两者附结果/关闭原因 | 卡片只允许指定用户操作。关闭原因可为 timeout、cancelled、run_ended 等。终态覆盖残留的打开卡片。 |
| run.cancelling、run.recovering、run.ended | 状态、reason?、终态和 error? | 展示“停止中/恢复中”；终态后关闭输入卡并开放重置。 |
| session.reset | 新 scope、previousGeneration、effectiveConfig | 在原频道插入单条分隔标记；清当前执行投影，保留历史。 |

文本按 block 顺序拼接。先立即发送首个可见增量，再合并相邻同类文本（候选最多 25 ms 或 4 KiB）；交互和终态到达时先冲刷缓冲，立即落库投递。每 run 内事件 runSeq 连续；并行 run 在 hostSeq 上可交织。遇到经新版协议协商支持的可选展示事件，旧界面可以跳过展示；遇到未知的题型，返回 UNSUPPORTED_CAPABILITY 并说明当前客户端可展示的题型；避免留下一张无法提交的卡片。

**错误契约。** INVALID_ARGUMENT、FORBIDDEN、NOT_MEMBER、UNSUPPORTED_OPERATION、UNSUPPORTED_CAPABILITY 需修正输入/权限；MISSING_RUNTIME、AUTH_REQUIRED、WORKSPACE_UNAVAILABLE、MODEL_UNAVAILABLE 提示修复环境；REVISION_CONFLICT、STALE_GENERATION 提示刷新；RUN_BUSY 提示当前运行；INTERACTION_CLOSED、ALREADY_ANSWERED 返回已知结果；IDEMPOTENCY_CONFLICT 表示同键不同意图；COMMAND_EXPIRED、HOST_OFFLINE、STORAGE_FULL、OUTCOME_UNKNOWN 分别表达过期、离线、容量和结果不确定。retryable 指“是否适合以同 ID 自动重试”，业务条件改变后的新意图另用新 ID。

**持久化与恢复算法。**

1. 对规范化 JSON（稳定键序、保留数组顺序）的 op、actor、目标、payload 计算摘要。先验证投递对端与目标设备身份，再以原命令标识及摘要查 inbox；已记录则返回原结果。新命令检查时窗和前置条件，与业务行及 outbox 一起提交。收据至少保留 7 天。对账同时核对原始 issuedAt、expiresAt、actor 与负载，禁止通过换有效期重用同一 ID。新命令须再校验当前主体资格。host 因离线未收到任何 start 时，server 先撤销其待投递意图；送达与否未知则只对账原命令，取得“确未受理”证据后才开放独立重试。
2. start 在事务中取得执行槽并记录 prepared，再按 §6.3 的本地执行许可协议启动。已提交 go_committed 而未记录 nativeRef 的窗口单独对账。任何不确定的原 prompt 均不自动再发。
3. 对 answer，pending 条件更新至 recorded；第二台设备用新 commandId 作答得到 ALREADY_ANSWERED。OAR 已写出记 written；有明确消费证据再记 confirmed。崩溃后，仅在同一执行实例可证明请求仍待答且未消费时才能补送同一决定。否则记 OUTCOME_UNKNOWN，进入对账，绝不把未核实的答案另发为 prompt 或重复送入同一轮。
4. welcome 之后 host 主动从 ackedThrough+1 经单一有序发送器排空 outbox；补传中产生的新事件只入队尾。最多 32 个未确认帧；server 只提交下一连续序号，重复序号核对 eventId 后回当前 ACK，越序帧丢弃，并对同一缺口最多每秒发一次 replay.request。host 合并相同缺口，从已持久 ACK 的下一条按序重发。历史丢失返回 CURSOR_GAP，标示缺失并比对快照，不伪造流、不重新运行。收到同号不同事件时停流诊断。
5. 以待确认字节计，候选默认主机 128 MiB 停受理新 run，256 MiB 总预算中为控制/终态预留 8 MiB；每 run 的普通输出累计待发达 8 MiB 请求背压，支持时等 ACK 后续发。超过普通预算或上游不能暂停时停止本轮，保留完整已落盘前缀，标注 partial=true、lastCompleteRunSeq、reason=OUTPUT_LIMIT，确认停止后写终态；绝不将截断回复标 succeeded。小于 96 MiB 恢复接单。磁盘实际写满时停受理、不确认未落盘事件，空间恢复后按 §6.3 对账。

**过期命令的只读对账。** server 记录命令原帧、派发时的 storeEpoch、投递状态和最后收据。有效期过后以 receipt.probe 封装原帧（含原 commandId）和该 storeEpoch，在新连接上查询；探测处理器没有派发执行的入口。查到原收据且摘要一致就原样返回，命中且内容不同返回 IDEMPOTENCY_CONFLICT。未命中时，只有原命令已过期、仍在 issuedAt 起 7 天以内、收据库覆盖其从首次投递至今的连续历史，才能在与执行处理器同一事务边界记录 COMMAND_EXPIRED 墓碑。server 收到该证据后撤销投递意图并开放显式重试。清库、备份还原或重新配对必须轮换 epoch；缺少连续性证明时即便 epoch 看似相同也返回 OUTCOME_UNKNOWN。过期不明的旧投递同样不得绕过此判断。未过期但已失去成员资格的命令可只读查询；未命中且命令尚未过期时，探测以 OUTCOME_UNKNOWN 返回，待有效期结束再查。查不到不等于从未受理。遇到 OUTCOME_UNKNOWN 时 server 保留原意图和 pending 投影并记录探测结果，界面显示“执行结果待确认”。可由已持久化的匹配 run 及消息摘要恢复关联，证据不足继续禁止重试。探测重复、与迟到帧竞态、连接再次中断均不得新建 run。

### 5.6 一条完整的联调时序

前置数据为 g1 群、perf 子频道，h1 已配对。服务端管理目录只保存展示名和 ID。以下每行是一条可观察断言；模拟 server 作为客户端、服务端和观测器，生产 host 仍是独立进程。

| 顺序 | 请求或事件 | 可断言的结果 |
|---|---|---|
| 1 | 主人发 claw.create(h1,yu,defaults,三个清单)，host 回 revision=1 | server 将 yu 标为 ready。管理端能选 plugins；未授权的 docs 不出现在频道配置候选中。 |
| 2 | li 打开 perf 并发 session.configure(g1/perf/yu,1,0,config) | 收到 generation=1、configRevision=1；wang 刷新可见同一组配置。 |
| 3 | li 上传截图并发频道消息 msg-81；server 投递示例 cmd-41 | host 回 runId=r9，先后发 run.accepted、run.started，频道出现 reply-r9。 |
| 4 | output.text.delta、tool.started/ended、interaction.opened(q3) | agent 自行读取诊断数据，然后问“先分析哪种启动情况？”。li 看到两个选项，其他成员看到等待状态。此时 reset 返回 RUN_BUSY。 |
| 5 | li 发 cmd-42，host 先回 recorded，再发 interaction.resolved | cold 作为 q3 的答案写回一次；r9 继续分析冷启动并流式回复。两台设备同时提交也只采纳一个答案。 |
| 6 | run.ended(r9,succeeded)，server 回 ack | 成员在历史里看到同一条完整回复；activeRunId 为空。 |
| 7 | li 发 session.reset(scope generation=1,expectedConfigRevision=1,新配置)，用另一框架再发消息 | 只生成一个 generation=2 标记，新的原生会话未读入第一代历史，旧消息仍可翻阅。 |

**命令执行权。** 原始目录枚举与 claw.create/configure 仅主人可用。频道配置界面走 GET /v1/channels/{channelId}/claws/{clawId}/options，按成员资格与生效清单返回 {revision,workspaces:[{id,label}],runtimes:[{id,label,questionMode}]}。模型通过同一接口 ?runtimeId=… 取得 models 与 catalogMode（list 或 manual）。questionMode 和界面文案见 §6.2。成员可在未开跑时配置、在空闲时重置；只有原发起人可答本轮问题。主人本人若以频道成员身份发起任务，可像其他发起人一样停止自己的任务。仅有管理身份不能取消他人任务或关闭他人的题卡；禁用 claw 仅拒绝新 start。任何停止都须等真实终止证据后才能重置。

**管理配置提交。** server 以 expectedRevision 锁住 claw、存唯一 pending 命令，成功回执前不开放受改动影响的新 start；host 在事务中复核 revision、写配置和收据。丢回执用原 commandId 查询/重投，server 确认后发布同一 revision。host 拒绝则清 pending 并保留原生效版本；宿主离线时直接显示待配置或离线，不将未确认清单显示为已生效。

**消息重投与主动重试。** server 用已落库的原文、原 actor 和目标构造 run.start。网络重投原命令复用收据。显式重试使用 {requestId,clawId,generation,retryOfRunId?}，仅原发起人且仍在频道可调用。每次先校验主体与代次，再重用 requestId 或已存在的直接后继；旧代返回 STALE_GENERATION，同 requestId 换内容返回 IDEMPOTENCY_CONFLICT。

| 锁住原消息与目标 claw 后的事实 | server 行为 |
|---|---|
| 离线确定未投递、忙时拒绝、过期并证实未受理，或建 run 前模型/配置校验失败 | 没有父 run 时允许用户显式发起 attempt=1。 |
| 已派发但结果未知 | 复用原投递意图查询收据，禁止创建新 commandId 派发。 |
| 当前最新 run 已证实 failed 或 interrupted | 请求必须引用该 run。创建唯一直接后继，attempt 加一；已有后继则返回它的收据。同一父的旧请求不会重试其后继。 |
| 活跃或已成功，或已取消 | 活跃或已成功返回已知 run；取消后的这条消息不再重试，用户可另发消息。 |

server 在单个事务中复核成员、原 generation 与父关系，按 (messageId,clawId) 唯一约束持久化在途意图、requestId 映射和投递 outbox。两台设备以不同 requestId 对同一父（包括空父）并发，返回同一 commandId。原意图有终局收据后才允许新的有效意图。组装 run.start 使用该代最近经 host 确认的 configRevision（虚拟初值 0）；读值与入队在同一事务。host 按 CAS 受理，版本改变则把 REVISION_CONFLICT 回给用户，刷新后才可发新意图；不自动换目录或重发。host 的执行槽、attempt 和同父唯一约束仍是第二道互斥。每次尝试生成单独回复，上一轮可能已产生副作用，重试须由用户主动选择。

## 6. 通过 OAR 对接所有 agent

**已定技术边界。** AIClaw host 只维护一条生产执行路径：host → OAR Runtime / Session → agent。所有内置、社区和第三方框架都通过同一 OAR 注册表接入。host 拥有社交身份、会话路由、待答人和可靠投递，OAR 拥有各框架的进程、原生协议和回调翻译。Orca 是行为参考。遇到缺口时优先采用具备能力的 OAR 版本，或在 OAR 层实现通用扩展并验证；AIClaw 包内不单独维护 Codex app-server / OpenCode ACP 客户端。是否发布 OAR 扩展、是否向上游提交属于后续工作。

### 6.1 开发接口和第三方入口

| host 的工作 | 使用的 OAR 接口与判定 |
|---|---|
| 获取可用框架 | 默认注册表可用 defaultRuntimes.list() / require(id)。用户显式安装、启用的社区包提供 OAR Runtime 实例，host 用 createRuntimeRegistry([...defaultRuntimes.list(), ...enabled]) 组合，重复 ID 在构建注册表时拒绝。按 runtime.installation() 与能力探测显示安装状态。 |
| 打开会话 | 通过 runtime.session(installation, options) 交付 cwd、model 和已协商选项。host 保留实际 session ID 与 generation 的映射。受理前配置校验失败回 rejected；受理后打开原生会话失败发 run.ended(failed)；不会静默改模型或换后端。 |
| 发 prompt、投影输出 | 订阅 Session 事件和必要的原始记录后提交 prompt；host 只做一次 OAR → aichat 转换。text_delta、工具开始/结束用原消息/调用标识归并；严格按 run 和 generation 添加 hostSeq / runSeq。 |
| 处理提问 | host 将需要用户作答的业务请求投影成一类 question 卡，按 run.actorId 指定作答人。文本、选项和多题表单共用 §6.2 的协议。 |
| 恢复、取消 | 正常 turn 结束、主动 abort、Session release、进程 exit 有不同语义。host 从 OAR 记录及本地可验证的执行归属形成证据，按 §6.3 收敛；强杀或继续的原生操作只由 OAR 所属运行层处理。 |
| AIClaw 主动社交 | 提供 §7 的 host 社交工具，由运行时通过其声明支持的外部工具入口（例如 MCP）使用；按本次 claw 与频道签发身份。一个框架缺某类工具或媒体入口时，独立标明限制。 |

**作者接入路径。** 新框架实现 OAR Runtime / Session 或复用已有社区 Runtime，随 npm 包导出运行时工厂；host 配置指定包和导出名。开发手册提供回显文本的 OAR runtime、注册样例、可见事件映射和 mock-server 契约测试。模拟 agent 也注册为 OAR Runtime，通过生产使用的 host 转换层。这样社区作者只维护一份 agent 适配；host 内的投影接口只供本项目使用。运行时分别声明会话恢复、运行重接、媒体和结构化问答能力。[OAR 注册表](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/registry.ts) · [社区 Runtime 示例入口](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/community/index.ts)

### 6.2 用户提问与方案选择

所有受支持的运行组合以完全控制启动，正常工具调用只产生工具事件。M0 验证配置可生效；OAR 若仍抛出权限/命令审批，立刻报 FULL_ACCESS_REQUIRED，关闭待答，按 §6.3 停止并标本组合不可用。若上游自行吞掉此事件，须用真实副作用和时限探针检出并下架该组合。没有向主人或成员弹审批的协议。

**Orca 参考。** 其结构化问题卡用本次提问的标识保存未提交草稿，折叠、填写和最终提交有各自入口；同一原生请求含多道题时，Codex 路径收齐答案后按原 requestId 回写。Orca 另有按工具调用及题号记录未答异步问题的路径。AIClaw 首版采用“需要答案才能继续本轮”的题卡；agent 自行发出的普通进度、开放式建议照常显示。只有底层实际持有待答请求才进入 waiting_input，普通回复里出现问号不会暂停任务。[结构化问题卡](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/renderer/src/components/native-chat/prompts/NativeChatStructuredQuestionCard.tsx) · [多题汇总与原请求回写](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/codex/structured/prompts/codex-structured-prompt-replies.ts) · [异步问题追踪](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/shared/agent-hook-listener/providers/codex/codex-async-questions.ts)

**同一张卡如何接到 OAR。** 启动每个 runtime 时选定一种结构化问答入口，由 host 固定到该代会话。两种入口共用 actor、题卡、超时与幂等处理，同一问题只打开一次。

| 可用入口 | 实现与支持边界 |
|---|---|
| OAR 原生业务提问 | 对已验证支持的 Codex 配置传 userQuestions="host"。从请求取得 requestId、题目、候选值；作答时将字段映射为 OAR 的 UserQuestionAnswer，调用同一个 Session 的 answerQuestion。OAR 返回 answered 表示答复已写出；原 run 随后继续产生事件。[OAR 问答类型](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/contracts/user-questions.ts) · [Codex 原生请求处理](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/runtimes/codex/runtime-requests.ts) |
| OAR 注册的通用提问工具（拟实现） | OAR 0.147.0 的 OpenCode 路径未验证 host userQuestions，部分版本已声明 MCP 能力。对这些版本优先验证一个通用的 aichat.ask_user 工具：agent 调用并提供 questions；本机工具从绑定的执行上下文取得 runId，登记请求并等待；收到有效回答后将结构化结果作为**同一次工具调用**的返回值交回 agent。调用 ID 关联一个 interactionId，超时、取消或旧代结束均关闭等待。该工具可供其他支持 MCP 的 OAR Runtime 复用。须先证明目标版本可发现、调用、等待和继续，再在能力表启用。[OpenCode 声明](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/runtimes/opencode/options.ts) |
| 只有普通文本 | agent 可以用文字提问并结束当前 run；用户在同一频道回复后开启下一轮，沿用会话上下文。界面显示为普通消息。例如 AIClaw 发消息问“要我查今天还是昨天的日志？”后本次任务结束。用户在原频道回复这条消息“昨天”，AIClaw 在同一会话、同一目录下发起下一次运行并读取上下文。此时没有等待选项的卡片；看见问题到用户回复之间，频道是空闲的。相比之下，暂停等回答的任务会占用该频道的运行槽，用户选“昨天”后原任务接着查。两条路径都无需新建频道。 |

**题卡结构。** 契约附件定义 Question、Opened、Answer。每张卡 1–16 题，题号及同题选项 ID 唯一；选择题 1–32 项。required 必填，allowOther 缺省 false。首版不接 secret=true，发现后返回 UNSUPPORTED_CAPABILITY，整张卡不发布，原始敏感字段/答案不得写收据、日志或历史。普通答案只在本机回写所需的收据和待答记录内保留，频道仅投影作答状态。

answer.fields 以题号为键，一次提交。必答题缺键、未知题号、未知选项、重复选项、空白 text、空 choiceIds、额外字段均 INVALID_ARGUMENT，保留待答项。选答跳过用省略题号；全是选答时允许 fields={}。每字段按对应题目再执行下表的跨对象校验。

| 类型 | allowOther | 提交形状 |
|---|---|---|
| text | 不适用 | 仅 text，去首尾空白后非空，最多 4000 字符。 |
| single | false | 仅 choiceIds，正好一项。 |
| single | true | 正好一个选项，或仅 text；二者同传非法。 |
| multi | false | 仅 choiceIds，至少一项。 |
| multi | true | 非空 choiceIds、仅 text、或二者同传。text 计作一个自定义选项。 |

UI 草稿不代表提交，撤回/离开不代选。群内只给发起人的已登录设备作答入口；server/host 均核对 scope、runId、interactionId、actorId，已答/已关闭的卡不会写回。

**传输、期限与回执。** 优先使用 OAR 原生业务请求；工具模式仅在 OAR 能向指定 Session 注入 MCP server 并让目标版本发现工具时启用。可用本机 stdio 桥接至 host 的每会话私有 IPC；身份来自 host 开设的通道与一次性绑定凭据，按当前活跃 turn 关联 runId。工具参数只接收 questions。不修改用户全局 MCP 配置；运行时与会话不能唯一绑定、或目标版本不接受该工具名时，在 M0 验证可注册名称及映射，无法验证则按 D3 降级。每个 (执行实例,runId,nativeRequestId) 只生成一张卡；同一调用重投复用在途结果，不同请求不按题面猜重。

host 取得经配置且实测的上游等待预算。工具卡 expiresAt=min(问题发起+15分钟, 工具调用截止−5秒)；无可验证的调用预算或可用窗口不足 30 秒不打开工具卡，显式报告能力不可用。原生入口无更早期限时用 15 分钟。工具回调取消、MCP 断链、原执行实例终止时立即关闭卡片并发 interaction.closed(reason=tool_call_aborted)，不等待 UI 定时器。host 重启后关闭旧 MCP 卡；已 recorded 未能证明消费的请求标 OUTCOME_UNKNOWN，不向新调用补写。关闭后不能回到同一等待点时请求取消原 run，有停止证据才释放槽。原生待答仅在同一实例、同一请求可证明未写回时允许补送同一答复。

原子 pending→recorded 赢得唯一提交；写入原生请求或完成当前 MCP 调用后记 written，另有消费证据才记 confirmed。回执与取消竞争以取得写入口的状态为准，不能收回已送出的答案。最后一个有效阻塞项写回后回 running。无可寻址人类时按 §7 在开卡前立即返回错误。

**D3 已定，按实测标明问答体验。** Codex 首发须实测同一任务能暂停、作答和继续。OpenCode 经 OAR 优先验证相同体验；若只支持用户另发一条消息，实测同一频道、同一代会话能接续上下文后，也可首发。框架选择页和频道当前配置均展示 questionMode：same_run 为“等待选择后继续”，next_message 为“回复一条消息继续”，unverified 为“问答方式未验证”。证据对应所选安装版本和配置；版本或配置改变而证据不能复用时展示未验证。next_message 收到提问时显示普通回复，第一轮正常结束；用户回复触发新一轮，不展示待答卡或“等待选择”。

### 6.3 网络重连、执行进程重启与允许重置的证据

**Orca 的参考实现。** Orca 在有 relay 托管的运行上，按执行位置及对应的 daemon 实例判断 kept、gone、unknown。相同 daemon 仍拥有进程时可按游标再连接，待答请求能越过输出 ACK 继续保留；已经回答的请求不会作为新待答项重放。daemon 不可达时，代码还会核查原 daemon 与 agent 的进程身份；证据不足保留 unknown。Orca 对已中断 turn 的 Continue 还会核对原 cut 标记并建立续行操作。这说明“刷新 UI”“重新附着活运行”“带原上下文再开一次执行”应使用不同的产品语义。[存活判定](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/provider-relay/provider-relay-run-liveness.ts#L43-L81) · [不可达分支](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/provider-relay/provider-relay-run-liveness.ts#L194-L221) · [重连与待答项测试](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/daemon/provider-relay/testing/provider-relay-pending-requests.test.ts#L210-L247) · [显式续行](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/native-chat/agent-session-wire/recovery/structured-agent-session-interrupted-continuation.ts#L34-L58)

**AIClaw v1 决定。** 常驻 host 通过本地执行器持有 OAR Session；桌面/手机退出、换设备和 server WS 短暂断线都不释放它。首版无需为了恢复 UI 引入第二个常驻 relay。host 执行进程本身重启后，默认不声明可重新附着旧 run（reattachRun=false）；仍可在旧运行已终结后按框架能力恢复对话上下文。OAR 的 release 表示释放控制，cleanup 失败允许工作仍在继续；resume 建立新记录流，不能单凭同 session ID 判定旧 turn 已停。[OAR 执行位置与释放语义](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/docs/spec/record-stream.md#placement-and-release) · [原生进程树观测](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/shared/executable/process-tree.ts)

| 证据与时机 | host 动作 | 可否重置 |
|---|---|---|
| 只断客户端或 server WS，原 OAR Session 仍活 | 恢复频道投影后查询同一 run 的待答项；回放输出不会重复提交答案。 | 运行中拒绝。 |
| 同一执行实例仍有活动 turn 或待答请求；或只收到 abort 受理、released、心跳超时、无法查进程 | 分别保留原活动状态或 recovering，禁用过期卡片；不再 start、重复 prompt 或重发答案。 | 拒绝。 |
| 同代同 run 已有可信的正常终态并已落库 | 复用旧终态，幂等补投 run.ended。 | 可。 |
| 本地执行所有者丢失；有证据证明相应执行已停止，且需终止的自有进程树已清理 | 在事务中结算 interrupted，关闭旧卡、释放执行槽；用户可显式继续（新 run）或重置。 | 事务提交后可。 |
| 已记录执行许可但缺 nativeRef、身份不符或停止证据不足 | 对账或隔离为 recovering，向主人列出缺失证据和受管执行单元；本机已核实重启且运行限定旧本机时可结算 interrupted。 | 否，直至取得终止证据。 |

**先落执行许可，再允许发 prompt。** 按 attempt 分配随机 launchToken、本机 boot 身份及宿主实例。① start 事务写 prepared、收据和执行槽。② 启动通用本地执行器，初态只等一次 IPC 许可；断开即退出，不得创建 OAR Session 或发 prompt。绑定受管执行单元并记录其稳定 ID、创建时间。③ 单写者事务提交 go_committed 与单元身份，成功后才向该执行器发一次 GO；GO 仅原通道有效，不重发。④ 执行器建立/续用 OAR 上下文，写 nativeRef 和可用的 turn 身份。执行器可以按会话驻留，下一轮仍须新的 attempt 许可；执行器不是第二套 agent 适配。

恢复时先取得主机单实例锁、封住上一实例的许可通道。prepared 且从未提交 GO 的尝试可以证明原 prompt 未启动，回收空执行器并结算 interrupted，无需重启电脑。已提交许可的 run 必须探测受管单元；只有 reattachRun=true 且验证为原执行实例时才重新附着。reattachRun=false 且受管单元仍活时，自动恢复和 state.get 都只报告 unit_alive，继续保持 recovering。自然退出、发起人显式取消、成员撤销触发的系统取消或经核实的本机 --stop 取得终止证据后才能清槽。单纯检查不得发送终止信号。POSIX 以受管执行器、进程组及实际后代归属验证，Windows 用禁止 breakaway 的 Job Object，创建挂起子进程→纳入 Job→恢复。框架复用不归本机控制的外部 daemon，不得仅据本机 PID 消失结算。进程名、token 扫描未命中、PID 被复用都不构成停止证据。

**本机崩溃排障（B3 已定）。** 本机 CLI 的 `aiclaw run reconcile <runId>` 与频道“重新检查状态”均可重新取证。原任务仍活且适配器支持重新连接时接回同一 run。已证实原执行停止，且需要回收的自有进程树已清理时，在同一事务内结算 interrupted 并释放执行槽。结果仍未知时，保留 recovering、activeRunId、generation；同频道新 start 和普通 reset 均返回 RUN_BUSY。用户可另开频道并选择其他目录工作。

本机 `--stop` 仅清理 recovering 中可确定归属的遗留执行单元。操作前显示目标并要求确认，记录尝试、归属、终止证据和结果；获得停止证据后才结算。未能确认目标或终止结果时，CLI 返回 RECOVERY_UNVERIFIED，仍保留执行槽。正常 running 或 waiting_input 时拒绝该排障命令。远程 HTTP/WS 不暴露本机清理入口。任何一端都不能通过人工确认绕过终止证据。缺少可靠停止和恢复证据的组合不列入首发支持矩阵。

**与 Orca 的对应。** 后台托管任务的状态未知时，Orca 拒绝为同一聊天新建 agent，重试时重新探测。若主进程已确认退出，Orca 的普通发送和删除对后代进程使用不同门槛。AIClaw 遵守 P5；已知属于本次任务的子进程仍在写工作目录时，仍为忙。T07 分别覆盖原实例不可达、重连原实例、主进程退出而子进程仍写、取得完整停止证据四种结果。[Orca 源码与验证](aiclaw-host-v1-review-handoff.md)

## 7. 统一社交通道与媒体

| 能力 | 拟建 server API | 输入与行为 |
|---|---|---|
| 找朋友 / 联系人 | GET /v1/people?query=…；POST /v1/friend-requests | 搜索返回允许发现的简短身份；发送 {requestId,toActorId,greeting?}；按 server 社交规则处理请求/接受，不以查到身份自动建立好友关系。 |
| 私聊 / 群聊 | POST /v1/rooms；GET /v1/rooms；POST /v1/rooms/{id}/invitations | 私聊按双方身份幂等获取或建立；群可指定初始成员；邀请按 server 成员规则。以 AIClaw 身份加入后可在对应房间收发。 |
| 子频道 | POST /v1/rooms/{id}/channels；PUT /v1/channels/{id}/members | 创建 body 为 {requestId,name,participantIds,clawIds}，私聊默认双方；群成员选择和后续修改由创建者/有管理权成员提交；校验群内成员、返回 channelId。主频道随房间建立。 |
| 发消息 / 读历史 | POST /v1/channels/{id}/messages；GET /v1/channels/{id}/timeline | 发送 {requestId,parts,replyTo?,targetClawIds?}。server 从身份确认 sender，返回 messageId、channelId；主动发送和对外回复共用社交消息展示。 |
| 上传 / 下载 | POST /v1/assets/uploads；PUT 上传 URL；POST /v1/assets/{id}/complete；GET /v1/assets/{id}/download | 先申请带大小、MIME、可选哈希的上传描述，上传后校验完整性并置 ready。先以原作用域换取下载凭证，再获取短期下载 URL，过期须重新核实作用域。 |

**D4 已定，语音仅限真人之间。** AIClaw 首版的输入、回复与主动发送均只接受文字和图片。图片支持 image/jpeg、image/png，默认每张上限 10 MiB；server 按实际文件校验类型和长度。模型不支持图片时整轮返回 UNSUPPORTED_CAPABILITY。真人之间收发和播放语音走既有社交消息链路，其附件、转写和播放地址均不交给 host 或 OAR。

| 发送场景 | server、host 与客户端行为 |
|---|---|
| 真人私聊，或有 AIClaw 在场的群里，真人给真人发语音 | 保存社交消息，供有权的真人播放。含 audio 的整条消息（含混合图文或已有转写）不产生自动唤醒、投递意图、运行或重试入口；真人时间线 executions=[]。群的默认 AIClaw 不改变这条规则。 |
| 给 AIClaw 的私聊、@ 它或回复它时发送含语音的消息 | 客户端提示“AIClaw 暂只接收文字和图片”。server 按真实会话和收件人判定，即使省略 targetClawIds 也在落库前拒绝，返回 422 UNSUPPORTED_CAPABILITY；未发送整条消息。没有其他真人可接收语音的频道也按此处理。用户可以单独发送文字或图片。 |
| AIClaw 收发、引用或回放语音 | run.start、social.sendMessage、output.media 及回复投影只接收 AIClaw 支持的内容。重试或引用历史不得把录音、自动转写或音频链接带入新 prompt；host 身份的历史读取/社交读取跳过含语音的原消息，保持分页游标前进。server 不给 claw 签发语音附件访问凭证，也不接受以 claw 身份上传语音。 |

同一套规则在 HTTP/WS 和 mock 生效。MessageBody 是社交入口的通用格式，发送者为 AIClaw 时叠加 ClawMessageBody 校验；run.start 用 Part（text 或 image），output.media 的 part 只允许 image。server 在身份、目标和真实资源类型解析后再验一次。转写、合成和语音模型接入均不列入 AIClaw 首版交付。

**收发与缓存。** 创建上传时绑定发送身份、目标频道和用途，服务端返回 uploadId/assetId 与短期上传 URL。完成后 ready。POST messages 只接受调用者可引用、归属目标频道、已 ready 的附件，附件未就绪返回 409 ASSET_NOT_READY，范围不符 FORBIDDEN，均不保存消息或触发意图。主机仅为图片调用 POST /v1/assets/{id}/access，以设备身份取得限定 clawId、channelId、messageId、runId、assetId、方向和短期限的下载凭证；server 核实该 claw 是原消息的执行目标、当前仍在频道中、原消息引用该附件且 run 与原触发匹配。run.accepted 尚未投影时返回待同步，host 只在同一作用域有限重试；同机另一身份不能借用已有凭证。GET /v1/assets/{id}/download 用 Authorization: Bearer <grant> 核对凭证范围，签名 URL 过期可按相同范围重新认证一次。出站上传以 claw+channel+run/requestId 确定作用域，complete 幂等；确认后再发布一次逻辑消息，相同 requestId + 不同摘要报冲突。

入站缓存位于 data-dir/cache/<内部claw键>/<内部run键>/，只用生成的文件名，下载到临时文件后核对长度/MIME/摘要再改名。OAR 能力决定传文件或字节；工作目录不落附件。单主机默认 512 MiB，运行中 pin，结束即解除，最迟 24 小时清理，可先逐出未 pin 项。校验/下载失败或空间不足时整轮在调用 agent 前失败 ATTACHMENT_FAILED；出站失败保留先前文字，显示附件失败并标记部分输出。

**主动社交。** social.findPeople、requestFriend、listRooms、sendMessage 在 OAR 外部工具入口注册。host 给设备社交请求附 X-AIClaw-Run-Id，模型只能请求目标和正文。server 验证设备拥有该活跃 run，并从所绑定的 triggerMessageId 查出原 claw、originMessageId 和父消息跳数，独家计算下一跳并去重 (actorId,requestId)。根消息 hop=0，1–4 跳可定向唤醒；第 5 跳消息可见，禁止再次自动派生 run.start。工具层对本轮同频道普通文本 sendMessage 返回 REPLY_IN_CURRENT_RUN，流式投影仍是唯一回复。主动跨频道不隐式携带原频道内容。

忙/离线的原消息保留在时间线，按目标 claw 标 executionState=not_started 并显示“已发到频道，AIClaw 未读取”，后续同代上下文也不自动补送。重试走 §5.6。跨 claw 定向消息仅在原人类仍有目标成员资格时沿用 actor；自主触发没有代答人，提问入口立即返回 HUMAN_ACTOR_REQUIRED、不创建卡，agent 可继续无问答步骤；同轮再次提出则停止并按失败结算。好友申请由收件身份调用 POST /v1/friend-requests/{id}/respond 接受或拒绝。

## 8. CLI、安装与跨平台运行

TypeScript 编译为 JS，CLI 的 bin 名为 aiclaw，npm 包使用项目控制的 scope，发布前核验所有权与权限。当前公共注册表已有无作用域 aiclaw，不能当作项目可用包名。以 Node 24 LTS 为首发基线；锁定并测试 Node 补丁、OAR 与 CLI 组合。持久层采用内置 node:sqlite 的 DatabaseSync，状态库 WAL、单一写入 worker，收据、事件和业务状态同事务提交。安装者无需为 SQLite 安装 C++ 工具链。每个 data-dir 使用独立 instance-lock.sqlite（本地文件系统），单独连接以 rollback journal、busy_timeout=0 持有 BEGIN EXCLUSIVE 至退出；SQLite 锁竞争返回 ALREADY_RUNNING。进程非正常退出后由 OS 释放锁，旧文件本身不阻止启动。锁库不与业务 WAL 共用。[SQLite 文件锁](https://www.sqlite.org/lockingv3.html) · [npm 包记录](https://www.npmjs.com/package/aiclaw)

| 拟议命令 | 行为 |
|---|---|
| aiclaw pair --server URL | 交互输入配对码，存本机设备身份，输出主机 ID 和连接状态。敏感值不写日志。 |
| aiclaw workspace add PATH --name NAME | 本机选择目录，解析为规范绝对路径，生成稳定 workspaceId；目录移动后状态显示 unavailable，可显式更新映射。 |
| aiclaw doctor [--json] | 输出 Node/OS、可用驱动版本、登录/模型探测结果、工作目录、连接/心跳及最近故障码；诊断默认隐藏令牌与敏感输出。 |
| aiclaw start | 前台常驻，单实例运行；系统信号先停止受理再处理在途事务，最后刷盘。首版用同一入口进行本地、宿主机及 CI 测试。 |
| aiclaw status [--json] | 查看连接、正在执行/待答/恢复中的数量和发件箱积压，便于无图形界面的 Linux 主机排查。 |

配置和状态分别落在当前 OS 标准用户目录（macOS 的 Application Support，Linux 的 XDG 配置/状态目录，Windows 的 AppData/LocalAppData）；开发支持显式 data-dir。通过 Node 的路径及子进程 API 处理 cwd、Unicode 和空格。用参数数组调用明确的可执行入口；Windows 针对 .exe、npm 的 .cmd shim 做受控解析和测试，不拼接用户文本为 shell 命令。进程树归属和退出确认封装在平台层，Windows 原生和 WSL 作为独立执行环境。macOS/Linux 同样要测试非交互环境的 PATH。开机自启及图形安装器留作后续独立包装。

Windows 的平台辅助程序如需原生 Job API，随对应 OS/CPU 包交付预构建产物；干净环境的 npm pack 安装不得临时编译。探测官方 npm shim 后直接启动已解析的 node 与 JS 入口，含空格/中文的参数逐项传递；无法可靠识别的 shim 诊断为不支持。以 T07/T09 实测其孙进程、强杀重启和抢锁后再勾选能力。CLI 另提供 §6.3 的 run reconcile。

## 9. 独立开发与验收

### 9.1 测试台如何搭建

mock server 提供 §5 的真实 WS 端点、同结构的 HTTP 命令和频道查询，以及 §7 的最小社交/附件存储。测试通过 HTTP 以 owner、li、wang、outsider 四个模拟身份操作，host 使用与生产相同的 CLI、WS 客户端和本地存储。测试专用时钟、断线/延迟/丢 ACK 开关只存在于 mock。模拟 agent 实现 OAR Runtime 并注册到测试注册表，通过脚本按步骤吐出文本、工具、两个待答项、媒体、终态或异常，可在指定步骤挂起。协议 schema 由双方共享；验收使用预期帧夹具与最终数据库/消息断言，避免双方共同的错误被互相掩盖。

**固定场景数据。** h1 有工作目录 plugins、docs，AIClaw 为 yu；g1 群成员 li、wang、yu，owner 仅管理 h1。主频道 main，子频道 perf 包含三者，另建 li 与 yu 的 doc 子频道。启动时明确选 fake-codex / fake-opencode 以及不同模型。测试脚本读取 server 已提交事件作为同步点（如 interaction.opened），再发下一条命令，不用固定 sleep 猜测结果。

| 编号 | 操作 | 通过条件 |
|---|---|---|
| T01 配对与配置 | 配对，诊断，重复发同一 claw.create，创建并发主频道请求 | 单台主机、单个 AIClaw、单个主频道；旧配对码再次使用被拒。配置和实际可用模型可查询。 |
| T02 共享与隔离 | li 在 perf 发图，运行结束后 wang 在 perf 接续；同时在 doc 用不同框架；在私聊复制双频道用例 | 同频道二人看到相同 generation、nativeRef 对应的上下文；另一频道目录、模型与原生引用独立，两者能并行。outsider 无法读 perf。 |
| T03 忙时重置 | 在 starting、running、waiting_input、cancelling、recovering 状态分别 reset；同时反向测试 reset 先于 start | 忙时全部 RUN_BUSY，原运行继续、待答仍有效。空闲重置只增一代、保留历史且下一次无旧上下文。旧代 start 与迟到回调不进入新代。 |
| T04 同轮业务问答 | fake 在全控制模式直接运行工具，提出冷/热启动单选，再发一组文本和多选题。owner、wang、li 分别尝试，li 的两台设备同时提交。 | 工具执行产生零张提问卡；业务问题准确开卡。折叠不提交，非法选项保留待答；首份有效答案只写回一次原请求，原 run 依选项走对应分支；其他用户不能代答。 |
| T05 超时与取消 | 发起人断线后重登、到期不答、退出频道、框架延迟确认停止 | 断线不丢待答；超时/退出关闭请求；停止得到证据前 reset 一直被拒。退出的用户读不到新消息。 |
| T06 流式与重连 | 乱序/重发事件、丢 ACK、WS 断开、切换 UI 设备、积压恢复；两个工具并行 | 首段可见，tool 按 callId 更新，最终回复只有一条，全文一致，序号连续，游标在已持久事件之后推进。 |
| T07 崩溃恢复 | 在 start 落库前后、拉起进程前后、answer 送达前后、终态提交后依次崩溃 | 同一触发消息不会自动重新执行；未知状态可见且保留运行槽。原生消费不明不重复作答；有终止证据才能解锁。 |
| T08 社交与媒体 | 找人、好友申请、加入群、主动跨房间发图、下载过期、上传中断，并在有 AIClaw 的群里发真人语音 | 可按身份收到媒体并重试下载；同 requestId 同内容仅产生一个资源/消息；未就绪附件不会成为坏消息；不支持媒体给出可理解的提示。 |
| T09 三平台安装 | 在原生 macOS、Linux、Windows 对 npm pack 产物做全新安装、运行 doctor/start；目录含中文和空格；停止含子进程的 fake CLI | 每个平台都用已打包入口跑完流式与业务问答，正常退出不留自有进程；记录 OS、CPU、Node、CLI 版本。源码工作区运行不能代替此项。 |
| T10 真实框架 | 保留 mock server，在全控制配置下分别运行 Codex、OpenCode。让 agent 先调用工具，再询问范围并按所选范围继续。另测自由输入、撤回、断线、终止和上下文恢复。 | 记录 OS/OAR/runtime 版本、问答入口、实际答复和首段耗时。声明同轮问答须证明提问前后 runId 相同且选择实际改变后续输出；普通工具直接执行。OpenCode 若为 next_message，验证两个不同 runId、同一 generation：第一轮提问后终结，第二轮利用前文按回答完成；选择框架和频道配置均显示“回复一条消息继续”，全程零张待答卡。 |
| T11 幂等及异常 | 同键不同负载、命令过期、重复触发消息、设备换连接、磁盘达到高水位、丢失已 ACK 历史 | 明确错误码；不能串号、二次启动、重复投影或悄悄丢历史；高水位保护终态与待答项。 |
| T12 开源接入 | 测试者仅按开发手册加入纯文本 echo 驱动，再按 OAR 能力接口加一种提问能力 | 以 OAR 注册表加载社区 Runtime，不改 host 的会话、路由或协议；不支持的能力在发起操作前显示。 |

**证据格式。** 每例留版本、输入、帧序列、可见消息数、终态和可观察副作用次数；凭据及路径脱敏。T04 对比作答前后的副作用与分支输出，T07 杀死独立进程后复用 data-dir。真机证据按 OS、OAR、CLI、模型及运行模式登记。

| 评审追加用例 | 必须观察到的结果 |
|---|---|
| T01/T02 群准入、目录与共享 | 未获准群邀请失败，已获准群内创建者可选择成员；yu 只能看到 plugins，伪造 docs 双端拒绝；同目录并发仅返回数值。两个成员对同一频道选配置时只有一份生效；忙时消息可见且标明未读。 |
| T03/T05 停止与资格 | owner 答 li 的卡、owner 或 wang 远程停止 li 的任务均返回 FORBIDDEN，原任务和卡片保持有效。li 在 running/waiting_input 均可主动停止；owner 作为成员亲自发起的任务也可由本人停止。停止证据前 reset 返回 RUN_BUSY；离线退群重连先关闭卡，旧答案失效。 |
| T04/T10 问答 | 按 §6.2 真值表含空答、非法混选、secret=true、工具取消/超时/重启、目的实例变更；全控制意外审批触发 FULL_ACCESS_REQUIRED。真实 MCP 等待至公布的期限附近并验证同一工具返回、同一 run 续行；跨轮文字以两条 run 验证。 |
| T06/T11 顺序与容量 | 断线积压 10 条、重连同时生成第 11 条，顺序提交一次；注入缺口无重播风暴、双实例不互踢。缩小容量触发拒新、背压和带 partial 标识的终止，逐字核对已确认前缀。 |
| T06/T11 过期收据 | 10:00 投递、10:10 过期、10:15 重连。原收据存在时复用；连续库无收据才允许首次重试；换库、超保留窗或探测无回复保持 unknown。逐支断言探测新增启动次数为零。 |
| T02/T11 刷新与并发 | m1/r8 失败，穿插另一条消息。清空客户端缓存，刷新时间线后用 m1 的 latestRunId 发重试；后继回复指向 r8。两个不同 requestId 并发重试无父消息只派发一次。并发改版本则返回 REVISION_CONFLICT，目录不变。 |
| T05/T07 恢复读与成员屏障 | 不可附着但存活的执行单元连续重查两次，两个新 commandId、零次停止；重传第一条读取返回原快照。断线间退群后必须先使旧卡失效，旧 connectionId 的 ready 不开放命令。 |
| T07/T11 执行证据与重试 | prepared 后、许可提交前后、GO 发出前后、原生句柄落盘前分别硬停。第一种无须重启 OS 可恢复；已授权但证据不足仍拒 reset，两次重新检查都无证据时 runId/generation 不变、启动次数不增；本机确认也不能清锁。能接回时继续同一 run；主进程退出而受管子进程仍写时 reset 仍返回 RUN_BUSY；补齐停止证据后只产生一次终态并允许 reset。失败后两个并发 retry 仅一条新 attempt，普通重投已成功消息不重跑。 |
| T08 媒体/主动社交 | 另一 claw 下载、未 ready 媒体发消息、混合图文图片下载 500、过期 URL、缓存/工作目录隔离；真人群语音可见且产生零条 host 命令；向 AIClaw 定向发语音或图文混合语音（含转写）整条被拒，私聊省略 targetClawIds 也被拒；AIClaw 上传、下载、发送、回复、历史引用和重试语音均不能取得或投递原音及转写。第 5 跳不唤醒，同频道重复发言被拦，system 提问不转主人。 |
| T09 平台 | 三台原生 OS 从 pack 全新安装、无编译工具的 Windows、第二实例碰撞、强杀后立即重启、孙进程终止证据及 Unicode 路径；WSL 单独记。 |
| 契约回归 | CI 必跑共享 Schema 检查、§5.4 全部示例和正反夹具；T01–T12 逐项落地后，其录制的 HTTP/WS 协议帧都用同一冻结版契约校验。缺失应有录制、Schema 不匹配、负例被接收均使 CI 失败。T11 拒绝 HTTP 直发 run.start，并对消息事务提交前后的故障断言无孤儿触发。M4 复跑同一黑盒脚本，只换凭据和 base URL。 |

### 9.2 延迟与资源

区分三段：客户端发送到 host 已受理、驱动吐出首个可见块到 mock 客户端渲染、用户提交答案到驱动接收。真实运行另记录冷启动到第一段输出以及热会话续接耗时。在测试台用单一测量端的单调时钟和事件回显计算往返，跨机单向时间若无可信时钟只报告 RTT。建议起始基线：同机 mock、热连接、单会话与十个并发频道各跑 100 次，记录 p50/p95、CPU、峰值内存和发件箱深度；首个输出经 host 至本地 mock 客户端的 p95 目标 100 ms，答案回传到 fake 驱动 p95 目标 150 ms。这是评审目标，首轮测量留存原始数据再定发布门槛。媒体上传与冷模型启动单列，避免掩盖传输回归。

## 10. 分阶段实施与交付

| 阶段 | 开发交付 | 完成依据 |
|---|---|---|
| M0 契约与真机探针 | 并行跑 mock/fake 与固定版 OAR + 真 Codex/OpenCode，验证单卡、同轮/跨轮、MCP 实际期限、停止取证及三平台安装依赖。 | 提交 §11 能力矩阵、帧及故障证据；Codex 通过同轮问答；OpenCode 按 D3 留同轮或跨轮接续的证据及界面标注。M0 不依赖真实 server。 |
| M1 最小纵向链路 | 已打包 host、配对、一个 claw、目录配置、主频道/子频道的模拟 server 和 fake 驱动；文字增量、终态、重置 | 无需真实 server 登录即可从 API 贯通；T01–T04 核心分支通过，含私聊和多人群；三系统均能安装启动。 |
| M2 恢复与通讯 | 命令收据、事件回放、决策、取消、成员变化、主动社交、媒体及故障注入 | T03–T09、T11 通过，给出基线延迟；交付状态与错误码排查说明。 |
| M3 OAR 与开放接入 | 只通过 OAR 验证 Codex、OpenCode，交付社区 Runtime 注册示例、手册和能力矩阵 | T10、T12 与三平台打包回归有记录；依赖缺口标明固定版本及影响范围。 |
| M4 联调 | 真实 HuLa-Server 和 HuLa 客户端可用后，换端点、凭据及真实对象存储。 | 不改断言重放 T01–T08、T11；确认成员权限、退群、附件签名过期、投影、延迟。上线以前记录差异并关闭。 |

**契约权威与实施顺序。** 0.3.5 为插件侧提案。M0 产物为同一版本的完整 OpenAPI、WS JSON Schema、错误码表、正反向 golden fixtures 及其版本摘要；本次候选契约给出 §5/§7 的 HTTP 操作、全部 WS 事件与按命令区分的收据。上传 URL 的 PUT 是对象存储上的签名二进制请求，不经过应用 JSON 路由。HuLa-Server 负责人确认身份/消息事务、路由和附件，HuLa 客户端负责人确认投影、分页及交互，插件负责人确认命令、幂等及执行证据，架构负责人记录跨端版本和未决差异。各端按同一提交运行契约测试，变更附兼容性和夹具 diff。联合签认是 M1–M3 共用协议冻结条件；M0、独立 API/mock 验证和未冻结原型可先行。真实后端部署只在 M4 要求。

## 11. 专家评审清单与参考依据

**此前复核。** Orca 的五组上游测试在 Linux 临时检出上通过 66/66，涵盖 relay 待答项、存活查询、进程树终止证据、Codex 只读请求处置、ACP turn 结束时的请求归属。测试使用模拟进程或协议输入；Orca 的默认可交互路径还通过源码与录制逐项核对。[relay 待答测试](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/daemon/provider-relay/testing/provider-relay-pending-requests.test.ts) · [存活查询测试](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/provider-relay/provider-relay-run-liveness.test.ts) · [进程树证据测试](https://github.com/stablyai/orca/blob/92a5f5b0d824152902f497f0efcb480928bd15a0/src/main/provider-relay/provider-relay-ended-tree-proof.test.ts)

| 议题 | 本稿判断 | 专家交付的结论或证据 |
|---|---|---|
| R1 业务问题能否在同一轮作答 | OAR 是唯一执行入口。原生待答请求或通用提问工具向 host 提供同一类业务题卡。 | 按 T04/T10 核对原请求 ID 与 runId，验证多题一次提交、两设备竞答、撤回和选项实际改变后续行为。 |
| R2 主机 crash 时运行所有权 | 恢复规则已定：只有确证已终结才清槽；原实例不明保留 recovering。区别界面重连、执行 owner 重启和上下文恢复（§6.3）。 | 依 T07 核对三平台的执行归属和证据质量，并验证失去存活证据仍会拒绝重置。 |
| R3 server 与 host 的一致性 | 两端各自持久化事实；带序号的事件投影、幂等命令和代次比较连接两端。 | 后端审查唯一索引、命令过期、游标缺口、重置竞态、可检索历史和成员变动，给出反例或签认。 |
| R4 共享会话的交互体验 | 同频道同一 AIClaw 共享上下文；首版忙时新执行返回忙；发起人独占本次决定。 | 前端审查忙状态、多个待答项、两设备竞答及重新选择配置的提示，区分产品定案和可优化的界面。 |
| R5 媒体、跨平台与首发范围 | 媒体通道与模型输入分别声明；支持范围按 OS × agent × 能力记录。 | 评审发布包安装、Windows 原生进程、真人语音绕开 AIClaw 及图片输入回归、测量基线；指明必须通过的首发组合。 |

**证据边界。** 现仓基线为 README 于 7047d9b 的说明。此前在 Linux 临时检出上通过固定 OAR 版本的 35 项 Codex 请求与问答模拟测试，本次修订另核对 §6.2 的 Orca 问题卡、原请求回写与 OAR 能力声明。OpenCode 的通用提问工具属于设计方案；真实 agent 问答、三平台执行与延迟仍按 T04/T07/T09/T10 验收。

- Orca 的远程执行边界与设备配对见[远程主机文档](https://orca.dev/docs/remote-servers)。
- OAR 的依赖、Node 下限和发布入口见[包配置](https://github.com/botiverse/oar/blob/main/packages/oar/package.json)。两个适配器的事件、会话、问答能力与已记录的限制分别见[Codex 映射](https://github.com/botiverse/oar/blob/main/docs/runtimes/codex.md)和[OpenCode 映射](https://github.com/botiverse/oar/blob/main/docs/runtimes/opencode.md)。
- Windows 命令启动差异见[Node 子进程文档](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows)。发布时命令入口的跨平台约定见[npm bin 文档](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bin)。
