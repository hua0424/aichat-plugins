# AIClaw 回环群准入协议 v1

[#559](https://github.com/huaaichat/aichatoverview/issues/559) 扩展[频道 v1](aiclaw-mock-channels-v1.md)。[正反样例](../tests/fixtures/aiclaw-mock-groups-v1-examples.json)和[校验器](../scripts/validate-aiclaw-mock-groups.mjs)分别调用 mock 与 Host 的校验逻辑。进程用例和边界见[离线验收](aiclaw-host-groups-acceptance.md)。

## 启用和默认值

仅用于管理模式的回环 mock。Host 配置 `mockHost.channels=true` 和 `mockHost.groups=true`。mock 的 channels 夹具提供真人 Bearer、私聊房间、群成员及群管理员，另指定独立的合成 Server 控制凭证 `server`。主人沿用管理模式的 owner。夹具中的 `admitted:true` 只表示既有 AIClaw 成员关系。**开关初值关闭，所有实例的允许群初值为空**。无群协议的频道夹具只能使用私聊。

登录在管理、频道头之外增加 `X-AIClaw-Groups: aiclaw.mock.groups.v1`，要求 `capabilities.groups.protocol` 回显同值。启用端拒绝缺失或错版。普通 start、线上 V2 和未启用的私聊不增加群请求。使用新数据根，带扩展投递的 Host 账本拒绝降级。群开关是 Server 持久状态，协议协商成功后仍须显式开启。

## 操作

`POST /api/v2/mock/groups` 要求上述群协议头、唯一的 `Authorization: Bearer …` 和 `Content-Type: application/json`。请求仅含 `action`、`commandId` 和下表附加字段。标识遵照频道小写别名规则。成功返回 200 和原 commandId。按认证角色、真人和 commandId 保存请求摘要。重试相同请求只回原回执，复用 ID 更改内容返回 409。协议、字段错误 400，缺授权头 401，身份或权限不足 403。

| 操作者 | action | 附加字段与效果 |
| --- | --- | --- |
| 合成 Server | switch | enabled 为布尔值。全局关闭时保留成员，但阻断邀请 AIClaw、加入子频道及群投递。 |
| 已绑定主人的管理身份 | preset | id 为受管实例，rooms 全量替换允许群，最多 64 个不重复的已知群，空数组撤销全部。 |
| 群管理员 | invite / remove | id、roomId。开关开启、主人预设、实例活跃且邀请人可交互才直接加入。移除后须重新邀请。 |
| 群管理员 | inviteUser / kick | roomId、user。邀请未入群真人或移除当前成员。 |
| 真人 | join / leave | roomId。本人接受有效邀请或退出。管理员不能在本示例中退出。 |
| 真人 | block | id、blocked。设置本人对目标 AIClaw 的屏蔽。 |
| 合成 Server | blockUser | id、user、blocked。模拟反向屏蔽，任一方向生效即不可交互。 |
| 原频道创建者 | addMember / removeMember | id、roomId、channelId、user。选择当前可交互群成员或移除同频道参与者。 |
| 原频道创建者 | joinChannel / removeTarget | id、roomId、channelId。将当前已入群 AIClaw 加入原有子频道或移出。 |

真人成员和邀请按真实 roomId 共享。AIClaw 准入按实例和群分别保存，屏蔽按真人与实例分别保存。真人重入不自动回到原子频道。AIClaw 移除后即使重新入群，也须由创建者重新加入子频道。群开关、预设、屏蔽和关系变更可在 Host 离线时登记。主人没有按 run 审批、作答或停止的接口。

## 消息与执行许可

[频道入口](aiclaw-mock-channels-v1.md)的群请求同时带频道和群协议头。主会话使用 main。创建子频道沿用 create，创建人选择真人，目标为路径上的实例。群 message 额外要求 mentions 数组，长度 1 至 64，元素必须全部是路径上的目标 ID，重复点名合为一份。此单目标入口拒绝混合目标，普通聊天与纯文本 @ 不生成任务。私聊请求不带 mentions。示例向 `/api/v2/mock/channels/first` 提交以下正文，版本取自当次 read。

```json
{"roomId":"team","channelId":"plan","action":"message","commandId":"ask-once","generation":"1","revision":"2","text":"route","mentions":["first"]}
```

- mock 以认证身份生成 trigger，冻结投递时频道内每个读者的授权摘要。摘要含实例、房间、频道、真人、开关代次、实例预设代次、AIClaw 和真人成员代次、屏蔽关系代次及子频道双方席位代次。代次由 Server 随机生成，撤销后重授不复用。原 commandId 跨授权代次重试返回 409。原会话键、忙态和空闲重置沿用频道协议。
- 协商后频道 ACK 和 receipt 查询携带 triggerDigest，即原 WS trigger 按收到的 JSON 字段顺序重新序列化后的 UTF-8 SHA-256 十六进制值。Server 核对原投递、当前权限、实例和摘要。跨群改写即使内外房间一致也不能取得许可。首次 ACK 还要求原连接和交接时限。
- 群任务在提交 GO 之前和 open 之后发送 start 之前，使用插件 Bearer 与群协议头向 `POST /api/v2/mock/plugin/groups/permit` 提交 deliveryId、runId、connectionEpoch 和 stage（go 或 start）。Server 复核双方原代次、当前路由和未终结状态，成功返回 200、原字段和 protocol。Host 要求在同一连接收到准确匹配的许可。超时、失联、失权或回显不符均不进入下一步。GO 已提交且无法取证时保留槽。
- 题卡在请求分派前和回包前复核，上传登记和最终发布各自复核。许可只针对当次操作。撤权前已经获准发出的在途命令或字节无法召回。撤权优先于 Server 裁决时拒绝新操作，终稿已提交则保留唯一原指针。

## 撤权和可见性

mock 在 SQLite 保存社交变更及回执，由原投递和当前代次差异计算待撤权清单。在线通过 `mock.groups.revoked` 下发，重连在 `ws.ready.payload.groups` 中提供同形快照，含 protocol、aiclawId、connectionEpoch 和 deliveries（投递 ID 数组，可以为空）。Host 在恢复回执、提交结果前先处理快照，未绑定的交接记为不可执行，活任务关闭题卡并向原执行器请求取消，已结束的未发布结果停止补交。未知写答不重发。

Host 只在确认未执行或已证停并持久化后回送 `mock.groups.stopped`，含 protocol、aiclawId、connectionEpoch、deliveryId。mock 仅接受当前连接上确实失权的对应任务回执，记为已停，禁止发布，不生成聊天回复。取消受理或单纯断线都不代表终止。丢失回执时重连再次处理原清单，未知状态保留执行槽和管理忙态。该机制独立于真人题卡取消。

| 内容 | 可见范围 |
| --- | --- |
| 消息、BUSY / DONE、最终文本或 Markdown 附件元数据 | 同实例、同频道且仍持投递时授权的成员。其他成员看不到私有运行标识。 |
| 业务问题、回答、题卡取消、运行预览 | 仅原触发人，另核对原任务和存活题卡。旁观成员通过频道 read 获取终稿。 |
| 下载 | 绑定原消息和附件，验证签发读者、频道与授权代次。失权者和重入后的新席位不能用旧凭证或新凭证取回旧附件，其他仍有资格的成员可下载。 |
| 本机历史 | 保留管理 v1 的主人只读入口与脱敏字段。 |

仅限小规模、单写者、合成关系和可信回环进程。频道创建、管理数据、社交快照与执行账本没有跨库事务或多副本保证。Server 无法仅凭 Host 回执证明运行或停止。生产开关、跨端协议和真实鉴权待 [#565](https://github.com/huaaichat/aichatoverview/issues/565)。
