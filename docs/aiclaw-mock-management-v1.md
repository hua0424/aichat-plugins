# AIClaw 回环主机管理与历史 v1

对应 [#557](https://github.com/huaaichat/aichatoverview/issues/557)。[正反样例](../tests/fixtures/aiclaw-mock-management-v1-examples.json)由[独立校验器](../scripts/validate-aiclaw-mock-management.mjs)分别调用 Host 和 mock 的验证逻辑。[验收与复跑](aiclaw-host-management-acceptance.md)使用真实 CLI 和合成身份。

## 协商和身份

只在 Linux 的 `serve --config <本地配置>` 启动管理循环。配置中 `mockHost` 含 `origin`（HTTP 回环 IP 加端口）、`hostId`、`hostKey`、`catalogs` 和可选本地 OAR Runtime 模块列表 `oarRuntimes`。每台测试主机和 mock 预置同一主机身份，模拟主人另外持有一次绑定码。测试启动器为真人主人和普通用户各发一份专用 Bearer。每个 mock 数据根承载一台主机和一个主人，合成真人身份由启动器提供，绑定和实例状态由 mock 持久化。实例使用各自独立的随机密钥、HTTP token、一次性票和 WS 连接。主机以 Server origin 和实例 ID 的组合划分私有数据根和 SQLite 进程锁。

以下 HTTP 操作均携带对应身份的 Bearer 和 `X-AIClaw-Management: aiclaw.mock.management.v1`，POST 采用 JSON。主机和实例两次分别协商。主机检查同步响应的 protocol 和 hostId，实例登录在原 `POST /api/v2/plugin/session` 增加协商头，并检查 `capabilities.management.protocol`。版本不符时拒绝建立管理连接。WS 沿用 v:2 和当前票据流程。普通 `start` 继续使用原 V2 帧与历史页结构。Markdown 和题卡分别沿用各自的能力协商。

## 管理和选择

下表的相对路径以 `/api/v2/mock/management/` 为前缀。

| 请求 | 身份 | 内容及边界 |
| --- | --- | --- |
| POST sync | 主机 | 每 200 ms 上报 hostId 和 inventory 数组，每项含 id 及 resources 三组别名。响应含 protocol、hostId 和 assignments，每项含 id、secret、revision、policy。仅返回已启用且仍在本机许可范围内的实例。 |
| POST commands | 主人 | 每次带 commandId、action、id。bind 使用主机 ID 和 pairCode。create 使用预留实例 ID、name 和 policy。rename、persona、configure 分别携带 name、persona、policy。start、stop、rotate 仅用基本字段。 |
| GET status | 主人 | 返回绑定、主机在线、别名目录及实例启停、名称、策略、版本和在线状态。主机最近一次同步在 3 秒内视作在线，实例另验在用连接、token 期限及代次。 |
| GET instances/{id}/resources | 普通用户 | 只返回本实例 policy，包含 allowed 和 defaults。 |
| POST instances/{id}/messages | 普通用户 | 发送 roomId、text、resources，202 返回 deliveryId。mock 创建投递，在原 trigger 上附 protocol 和 resources。 |

主机本地 `catalogs[实例ID]` 定义可用资源上限。runtime 把别名映射到 frameworkId 及可选 adapterId，model 映射到本机模型名，directory 映射到工作目录。主机只上报别名。主人可在上限内给三个维度分别选择非空允许列表与默认值。普通用户的 resources 可省略任意维度，首次绑定时取默认，后续沿用会话锁。mock 拒绝越界和未知字段，Host 在 ACK 前复核选择，执行前核对本地目录、会话锁、启用包、版本、安装和探测结果。别名或安装失效会阻止执行。完整地址优先，其次为本机 configure 保存的 agentDefaults。只有本机配置可指定包或模块。

命令摘要按解析后的 JSON 序列化计算，重试沿用命令 ID、字段顺序和值。同一 ID 的相同请求返回原回执，内容冲突返回 409。单写者 SQLite 一次保存状态和回执。改名及人设更新递增 configVersion，并推送原配置通知。启停、轮换和资源重配还递增凭据代次、更换密钥并关闭旧连接。已有未终结 run 时这四项返回 409，避免管理动作打断他人任务。普通重登保留有效的旧 Bearer。旧代次的密钥、Bearer 和票据在轮换后失效。只有原发起人的有效题卡读者身份可提交答案，管理入口拒绝 answer、cancel 和其他未定义操作。

## 主人历史

主人使用 `GET /api/v2/aiclaw/{id}/history/sessions` 或追加 `/{sessionRef}/records`。可带 limit（默认 20，1 至 100）和 cursor。mock 复核主人和实例，在该实例当前连接发送 `history.sessions.query` 或 `history.records.query`。payload 包含 protocol、aiclawId、connectionEpoch、limit、可选 cursor，记录查询另含 sessionRef。返回相应的 .result，复制 requestId、protocol、aiclawId、connectionEpoch 和适用的 sessionRef，另含 page 或 error。

- page 只有 items 和 nextCursor。会话项只有 sessionRef、frameworkId，记录项只有 runId、state。mock 复核 run 的实例归属，禁止额外字段，返回前重验连接、代次和授权。
- Host 按追加顺序分页。游标为 v1、位置和 HMAC-SHA256 的 base64url 值，以点分隔。密钥为该代实例密钥，签名范围含协议、实例、查询类型、会话、limit 和位置。换代后重新从首页读取。末页 nextCursor 为 null。
- 单个 WS 响应连同封套最多 4096 UTF-8 字节。Host 按实际序列化大小缩页，mock 在返回 HTTP 前复核原帧长度和内容。HTTP 只返回 page，缓存策略为 private, no-store。无效查询或游标返回 400，非主人及跨实例引用返回 404，异常响应返回 502，离线或断连返回 503，超时 8 秒返回 504。
- 已确认结果取 COMPLETED、FAILED、CANCELLED 或 NO_REPLY。两种发布路径都要求持久化 confirmed，单有文件、已登记附件或已发 POST 均无法证明成功。待确认和拒绝分别显示 PENDING_PUBLICATION、PUBLISH_FAILED。其他状态为 QUEUED、RUNNING 或 UNKNOWN_AFTER_RESTART。题卡等待映射为 RUNNING。历史读取只访问本地账本。

本协议只覆盖插件回环验收。真实服务的管理接口、历史项和错误形状仍需跨端签认。
