# AIClaw 主动社交 v1 回环协议

[#561](https://github.com/huaaichat/aichatoverview/issues/561) 沿用 [NB3](aiclaw-host-v1-review-handoff.md) 和 [§7](aiclaw-host-v1-design.md#7-统一社交通道与媒体) 的来源、跳数、普通回复和问答决策。下列接口只在插件和独立回环 mock 之间使用。冻结的线上 Server V2、旧 Node 和 OpenClaw 入口保持原协议。[正反向量](aiclaw-mock-social-v1-examples.json) · [校验器](validate-aiclaw-mock-social.mjs) · [双路径示例](../packages/aiclaw-host/examples/social.mjs) · [验收记录](aiclaw-host-social-acceptance.md)

## 协商和本机接口

Linux `serve` 使用全新实例数据根。设置 `mockHost.channels`、`groups`、`images` 和 `social` 为 true。独立 mock 设置 `questions: true` 并提供含 `server`、`users`、`rooms`、`images: true`、`social: true` 的 channels 夹具。origin 只能是 127.0.0.1 或 [::1] 的 HTTP 回环地址。沿用[管理](aiclaw-mock-management-v1.md)、[频道](aiclaw-mock-channels-v1.md)、[群准入](aiclaw-mock-groups-v1.md)、[图片](aiclaw-mock-images-v1.md)和[同轮问答](aiclaw-mock-questions-v1.md)的协商。

- 登录增加 `X-AIClaw-Social: aiclaw.mock.social.v1`。Host 开启时必须收到同值的 `capabilities.social.protocol`，缺失或错版在 WS 认证前停止。已有 AIClaw 定向投递的账本拒绝降级。普通 start 和未开启的 Host 不发此头，不接受 AIClaw 触发，不提供社交调用。
- [SPI 1](../packages/host-adapter-sdk/src/index.ts) 新增可选能力 `social`。直连适配器在框架、probe 和实际 Session 均声明能力后，`run(key,input,emit,social?)` 才可获得本轮回调。图片另需 images。OAR 0.147.0 的本机可控 Runtime 模块显式导出 `bindSocial(sessionId, call)`，按 Session 绑定同一回调，返回解除函数。内置真实框架没有这个入口。
- 执行器用自己的 RunKey 和递增序号关联 IPC，最多八个未返回的调用。Host 只在当前执行器获 start、运行中且未失权时处理，核对 run、代次、attempt 和执行 ID。拒绝未知字段、身份、原消息、链路、跳数、语音、路径、URL 附件和旧图片引用。回包按动作校验。实例 secret、Bearer、票据、下载凭据和 HTTP 客户端均留在 Host。受管包属于同一 UID 的可信代码，进程边界不提供恶意包隔离。

## 动作

`await social(request)` 返回表中的公开字段或单个 `error`。请求只含 action 及表中列出的字段。别名依照频道协议。requestId 是发送者范围内的幂等键。

| action | 附加输入 | 成功返回 |
| --- | --- | --- |
| findPeople | query 为非空小写别名片段 | people 为可发现的合成真人和活跃受管实例 ID 数组，排除自身及双向屏蔽 |
| requestFriend | requestId、to | invitation 为 UUID。尚未成为好友 |
| listRequests | 无 | requests 为当前收件人仍可处理的 invitation、from 列表 |
| respondFriend | requestId、invitation、布尔 accept | accepted 为处理决定。只有收件人可以决定一次 |
| listRooms | 无 | rooms 是允许的目标列表，每项含 roomId、channelId、grant，定向项另有 targetId |
| readMessages | target 为不带 targetId 的列表原项 | messages 最多 50 条，约 960000 字节预算。含 messageId、senderId、text 和可选 images 附件 ID 数组 |
| sendMessage | requestId、target、非空 text，UTF-8 上限 262144 字节 | messageId |
| sendImage | requestId、target、image 含本轮 attempt、mime、Uint8Array bytes | messageId |

例如，在一轮私聊中选择可访问的 team 群主频道发起定向协作。请显式编写公开内容，工具不会复制原频道上下文。

```js
const result = await social({ action: 'listRooms' });
const target = result.rooms?.find(t =>
  t.roomId === 'team' && t.channelId === 'main' && t.targetId === 'second');
if (target) {
  const requestId = 'post-' + crypto.randomUUID();
  const receipt = await social({ action: 'sendMessage', requestId, target, text: '请核对公开日程。' });
}
```

真人用合成 Bearer、社交头和 application/json 调用 `POST /api/v2/mock/friends`，只开放申请、待处理列表和接受或拒绝。既有一对一私聊视为已建联，接受真人与 AIClaw 的新关系后生成 `friend-{invitation}` 私聊，双方独享。群关系仍由开关、主人预设、管理员邀请和创建者选择决定。只允许在本实例已加入的频道读写，主频道可显式选择同群另一活跃实例。沿用 #558 的实例隔离，两个实例同名的私聊和子频道互不连通。本版跨 AIClaw 唤醒只开放群 main。查人或建联不会加入群。

## Host 请求和权限

独立 mock 的 `/api/v2/mock/plugin/social` 需要以下头。仅 Host 生成这些运行字段。

| 头 | 来源 |
| --- | --- |
| Authorization、X-Connection-Epoch | 本实例当前登录 Bearer 和活跃 WS 代次 |
| X-AIClaw-Social | 上述协议值 |
| X-Run-Id、X-Generation | 当前运行和已锁频道代次 |
| X-Source-Message、X-Trigger-Digest | 本轮 trigger 的消息 ID 和原 trigger JSON 的 SHA-256，含实例、房间、频道、代次及附件 |

mock 按凭据反查身份，要求原投递已获 start 许可、同一登录、未终结且原成员授权仍有效。私聊在协商后也走 go 和 start 二次许可。WS 重连沿用登录时须换新连接代次。mock 持久记录已发 start，但其社交许可只保留在原登录的内存中。重启或重新登录后，旧 run 不能获得新许可。不能确认停止时原槽保留 recovering。

grant 是本轮、不透明的目标授权摘要。mock 从关系和会话重新计算，覆盖发送和定向目标的相关席位、开关、预设、接收双方屏蔽代次及频道代次。伪造目标、跨实例或跨轮挪用、撤销后重授、重置后复用旧 grant 均被拒。对读者另冻结消息发布时的可见资格。普通群成员退群再入、屏蔽再解除均不能读取旧消息和旧图。已发送的在途数据无法召回。

- 普通调用用 POST JSON。发图用 PUT 原始 PNG 或 JPEG，附 Content-Type、图片协议头、X-Content-SHA256 和 X-Social-Command。最后一项为去掉 image 后 JSON 的 UTF-8 base64url。Host 在本地检查 attempt 和容器，mock 在流入前、图片登记时和提交前校验授权，沿用单件 52428800 字节、READY、72 小时、摘要及一次性投递绑定。定向图片经 #560 的下载、HEAD 复核和只读文件路径进入目标适配器。真人以原身份 Bearer 和图片协议头访问 `GET /api/v2/mock/social/image?id=实例&messageId=消息&attachmentId=附件`，逐次核验实例、消息、对象和读者资格。
- 同频道无 targetId 的普通文字和图片由 Host 与 mock 分别拦截，返回 `REPLY_IN_CURRENT_RUN`。正常回复仍走原终稿。发送成功只确认消息提交，不保证目标执行。身份无效 401，未协商或运行失效 404，格式错误 400。业务拒绝用 200 的 `{error}` 给出 FORBIDDEN、REQUEST_CONFLICT 等。Host 在本地另可返回 INVALID_ARGUMENT、IMAGES_UNSUPPORTED 或 UNAVAILABLE。
- mock 在 channels.sqlite 按发送者和 requestId 保存唯一记录，摘要包括 run 和解析后按原字段顺序序列化的命令，图片另含 MIME 和 SHA-256。先复核权限，再查幂等。同内容返回原回执，换内容或换 run 冲突。Host 丢响应时至多在同一活执行和连接内原样重试一次。未知结果只能用同键确认。

## 消息链和无人作答

mock 从当前 run 的原消息 ID 沿持久消息的 source 反查，必须追到真人频道命令。根为零，逐条计数，既不接收调用方的 hop，也不使用调用方的根 ID。先提交消息及回执，随后只对前四跳的显式定向消息尝试一次频道交接。目标仍须通过频道配置、版本、忙态、ACK、两次许可和原会话检查。第五跳只投递。无执行许可的定向消息在真人频道可见，带 `executionState=not_started`。忙、离线、失联、重启及重复请求均不自动补发或补唤醒。提交后交接前崩溃可能留下可见但未执行的消息。

本版把 AIClaw 发起的定向协作作为自主触发，不授予原私聊人或主人跨频道代答权。投递明确标记 `senderType=AICLAW` 和唯一 mentions 目标。沿用 triggerUserId 槽位记录发送实例，Host 和 mock 同时拒绝将其当作真人答题凭证。支持同轮问答时，首次原生问题直接收到 `{kind:"declined",reason:"HUMAN_ACTOR_REQUIRED"}`，零题卡，可以继续非问答步骤。第二个不同问题请求触发取消，有停止证据后结算 FAILED / HUMAN_ACTOR_REQUIRED。普通真人触发沿用 #556 的原发起人权限。

## 定向运行的公开终稿

[#572](https://github.com/huaaichat/aichatoverview/issues/572) 沿用[群准入的可见范围](aiclaw-mock-groups-v1.md#撤权和可见性)。同群 main 的 A 定向唤醒 B 后，两侧仍按原权限展示社交原消息。只有 B 的频道投影该次运行。真人必须在原受众中，读取时仍持双方对应的成员代次和资格，原路由仍须有效。退出重入、屏蔽再恢复均不能取回旧结果。

- 真人读取 B 频道时，已获运行许可的原消息带 `state=BUSY`，终结后为 `DONE`。只有产生回复 ID 的成功结果才带一个 `final`，包含正文或公开附件元数据。无回复和失败不带终稿。未获许可沿用 `not_started`。
- B 的适配器用本轮不带 targetId 的授权读取本频道。回复紧随原消息，使用持久的回复 ID 和 B 的实例 ID。文字返回正文，图片返回空正文和 `images` 中的附件 ID。原消息与回复分别计入已有条数和字节预算。
- 两个视图都从原投递读取结果，不追加社交消息或触发唤醒，不返回私有运行标识、问题和凭据。发送实例不能借定向项读取目标的运行结果。

[双路回归](../packages/aiclaw-host/test/social.test.mjs) 使用真实 Linux Host、可控 OAR Runtime 与直连适配器，覆盖丢回执、重复请求、重连、重启和撤权。独立回环只验证读取行为，线上 WS 分发仍待 [#571](https://github.com/huaaichat/aichatoverview/issues/571) 取证，真实联调见 [#565](https://github.com/huaaichat/aichatoverview/issues/565)。
