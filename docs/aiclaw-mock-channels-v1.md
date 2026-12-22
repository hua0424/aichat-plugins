# AIClaw 回环频道协议 v1

对应 [#558](https://github.com/huaaichat/aichatoverview/issues/558)。配套[正反样例](../tests/fixtures/aiclaw-mock-channels-v1-examples.json)、[离线校验](../scripts/validate-aiclaw-mock-channels.mjs)及[进程验收](aiclaw-host-channels-acceptance.md)。以下仅适用于独立回环 mock，线上 V2 不增加接口。

## 协商与权限

沿用[管理 v1](aiclaw-mock-management-v1.md)的 Linux `serve`、主机绑定、实例目录和本机策略。在本机配置设置 `mockHost.channels=true`，mock 显式传入 channels 夹具。只允许管理模式的 HTTP 回环 IP。实例登录额外发送 `X-AIClaw-Channels: aiclaw.mock.channels.v1`，校验同值的 capabilities.channels.protocol。任一端缺少协商或错版都无法建立频道连接。原管理模式与普通 start 不发送此头。示例使用全新实例数据根，已有投递的旧账本不自动转换，频道账本也不经旧协议恢复。预览、题卡和 Markdown 分别协商。

mock 预置真人 Bearer 到身份的映射，以及按实例、房间绑定的合成私聊或已准入测试群。私聊只有一名真人对端。群入口自 #559 起要求额外协商[群准入 v1](aiclaw-mock-groups-v1.md)，显式开启并由主人预设。原 admitted 标记只用于模拟既有成员关系。频道模式禁用原管理 messages 入口，Host 忽略分离的 aiclaw.trigger。管理者只能使用原管理权限。真人入口不接受代填触发人、取消、强制重置、目录路径或安装参数。题卡另用原发起人的本轮读者凭证，不能跨 run 使用。群消息另需显式 mentions。

## 真人请求

向 `POST /api/v2/mock/channels/{aiclawId}` 发送 JSON，携带真人 Bearer 和上述频道协议头。每项都有 roomId、channelId、action。标识采用管理 v1 的小写别名格式。每个房间保留唯一的 main，不能再创建同名频道。除 read 外都需要 commandId。configure、message 和 reset 还需发送读到的 generation 和 revision，二者均为从 "1" 开始的无前导零十进制字符串，最多 64 位。独立的 configVersion 仍为实例 profile 的下限。

| action | 附加字段 | 成功响应 |
| --- | --- | --- |
| create | members 含 1 至 64 名不重复的本房间成员，必须含创建人 | 201 返回 channelId 和 members。私聊只能选本人。 |
| read | 无 | 200 返回 state、members 和 messages。只读本频道，消息含原代次、发送者、正文和可用的 runId、终稿指针或忙态标记。 |
| configure | resources 含 runtime、directory、model 三个许可别名 | 200 返回 state。未锁定时按版本比较并更新，revision 加一，同一旧版本并发提交只有一个成功。 |
| message | text 为合法 UTF-8 文本，上限 262144 字节 | 202 返回 deliveryId、sessionRef 和可选 warning。表示 Host 已接收交接，执行仍需原 receipt 许可。 |
| reset | 无 | 空闲时 200 返回新 state。generation 和 revision 各加一，移除选择和上下文，保留频道、成员及原有消息。 |

state 含 channelId、generation、revision、locked，配置后增加 resources 和不透明 sessionRef。每一代需先显式选择，首次接纳消息即锁定，已选别名按 #557 在两端验证。runtime 可映射到指定适配器与框架。真实路径由 Host 解析，包、版本、安装身份、实际模型、目录和地址按原会话锁固定。相同本机目录有其他频道在途时，返回 `warning: "SHARED_DIRECTORY"`，不披露路径或另一个频道身份。

身份错误 401，非成员及未准入房间 404，选择房间外成员 403，格式、未知字段或越界资源 400。并发冲突与陈旧写入为 409。常见错误包括 STALE_CHANNEL、CONFIGURATION_REQUIRED、SESSION_LOCKED、CHANNEL_EXISTS 和 RUN_BUSY。忙时第二条消息在 read 中保留 `unread=true, executed=false, reason="RUN_BUSY"`，不会发送 ACK，也不在空闲时补跑。未上线返回 503，WS 无有效答复返回 502。沿用 V2 错误封套。

## WS、持久化和重试

使用 v:2，mock 发 `mock.channel.request`，Host 回 `mock.channel.response`。一次 RPC 使用独立 requestId，响应需来自原连接。共同字段为 protocol、connectionEpoch、aiclawId、operationId。请求另含 roomId、action、channel，后者只有 channelId、generation、revision。read 填初始版本占位。configure 附 resources，message 附 trigger。trigger 使用原投递字段，附相同 channel，deliveryId 等于 operationId。Host 核对内外实例、房间、频道版本、连接和投递，按频道已选配置派发。回复 result 为表中 state 或投递回执或单个 error 错误码。create 由 mock 本地裁定。RPC 在途上限 64，3 秒超时。

- mock 在 SQLite 保存成员、原消息和请求记录。键为实例、真人、commandId，摘要按解析后 JSON 字段顺序和值计算。鉴权和输入校验通过后，先登记随机 operationId，再发 WS。相同请求返回原裁决，换内容报 REQUEST_CONFLICT，换代后也不重新执行。未知结果只用原 operationId 发 lookup，查不到返回 UNKNOWN_REQUEST，不能猜测已执行或静默重试。再次发起新操作应先 read 并用新 commandId。
- Host 数据根由 origin 与实例隔离。频道当前状态按房间、频道标识定位，历史会话锁另含 generation。成员身份不进入会话键。Host 在原单写者内同步检查版本、在途投递、忙态、槽和恢复状态。裁决与投递一次原子落盘，随后回 RPC 并走原 ACK、receipt、profile、probe、GO、受管进程与 outbox。启动前已保留交接，未确证停止的取消、等待作答和恢复都保槽。RUN_BUSY 也有回执，不取消或排队。
- 重置仅分离已证空闲的执行器。旧锁保留历史引用并清除 nativeRef。本机保留适配器、框架和 nativeRef 的组合摘要，阻止新会话沿用另一上下文。新配置分配新 sessionRef，下一轮以 create 打开。旧代已落盘的 outbox 可按原 run 补交，终稿与预览始终归属原消息。预览与下载读者限实例、房间及频道，题卡限原发起人、run、投递、interactionId 和活执行单元。历史页逐项核对实例与 sessionRef。重启不重放 GO，已提交 GO 却无终止证据的频道保持 recovering。

本协议面向单写者离线验收，使用有限测试消息，read 返回完整频道消息列表。生产分页、跨端协商、用户与成员代次治理、多副本及恢复裁决需要另行验证。
