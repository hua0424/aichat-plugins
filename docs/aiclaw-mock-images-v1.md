# AIClaw 图片 v1 回环协议

[#560](https://github.com/huaaichat/aichatoverview/issues/560) 的插件侧实验协议，只适用于本地 HTTP/WS mock。[固定正反例](../tests/fixtures/aiclaw-mock-images-v1-examples.json)可用 `node scripts/validate-aiclaw-mock-images.mjs` 对照 mock 与编译后的 Host 校验。[进程验收](aiclaw-host-images-acceptance.md)含端到端命令。

## 开启和边界

本机 `serve` 配置的 `mockHost.channels`、`groups` 和 `images` 均为布尔 true，origin 必须是 127.0.0.1 或 [::1] 的 HTTP 回环。mock 开启 channels.images。沿用[管理](aiclaw-mock-management-v1.md)、[频道](aiclaw-mock-channels-v1.md)和[群准入](aiclaw-mock-groups-v1.md)三套 v1 协商。登录额外发送 `X-AIClaw-Images: aiclaw.mock.images.v1`，必须收到以下字段。错版或缺失在 WS 认证前停机。已有图片账本禁止关掉协商后恢复。

```json
{"capabilities":{"images":{"protocol":"aiclaw.mock.images.v1","maxAttachmentBytes":52428800}}}
```

未开启时不发送新头、复合消息、图片结果或图片 RPC。冻结 V2 单 IMAGE 保留原 GET、签名检查和 Range 续传行为，内部改用相同流式落盘。未提供通用 FILE 的适配器输入。真人语音、音频、附转写的定向语音在 mock 真人入口被拒，既不创建任务也不转交转写文本。Host 同样拒收语音消息类型。纯文本中的路径、Markdown 链接和工具输出没有上传语义。

| 用途 | 授权依据 | 终态 |
| --- | --- | --- |
| 真人输入 | 上传者原权限、实例、房间、频道、唯一投递、原消息及该 run | 只形成当前输入材料 |
| 插件图片 | 本轮可信完成、唯一 run 和投递摘要、当前成员及路由 | IMAGE 引用及一个图片事件 |
| [完整 Markdown](aiclaw-mock-markdown-result-v1.md) | 原 Markdown 协商、run 和当前权限 | MARKDOWN_ATTACHMENT 引用及一个 FILE 事件 |

## 输入和执行

1. 真人使用合成 Bearer 和频道、群、图片三个头，将原始 PNG 或 JPEG 以对应 MIME 送到 `PUT /api/v2/mock/channels/{instance}/{room}/{channel}/images`。mock 在读流前和登记前核对成员，流式计数、计算 SHA-256 并暂存。单件上限 52428800 字节，超限 413，类型不支持 400，容器首尾不符 422。成功 201 返回 `{attachmentId,contentType,byteSize,state:"READY",sha256,expiresAt}`。有效期从登记算 72 小时，按 mock 时钟在等号处失效。
2. 在频道 message 命令增加 `images` 和图片头。1 至 4 个不同的附件 UUID 按序绑定，只能用本人原权限在同实例、房间、频道上传的可用且未绑定对象。text 允许为空，UTF-8 上限 262144 字节。群仍要求显式 mentions。重复命令先查原回执。附件被一次性绑定到本次投递，后续执行失败需要重新上传。mock 构造 `message.kind="IMAGES"` 和 `body={protocol,text,images:[…完整元数据]}`。Host 严格校验字段和版本，任何一件非法都不提交文本。
3. 频道请求、回执、原成员及重入限制沿用群 v1。ACK 与查询绑定原始 trigger JSON 的 SHA-256，覆盖实例、房间、频道及代次、消息 ID、seq、发起者、投递、原连接及全部附件元数据。取得唯一 run 后，Host 使用插件 Bearer、图片头、`X-Run-Id`、`X-Connection-Epoch` 和 `X-Trigger-Digest` 调用 `GET /api/v2/plugin/deliveries/{deliveryId}/attachments/{attachmentId}/content`。每次核对同一活动连接的 token、授权 run、未终结、投递及原成员、对象绑定和有效期。失权 404 优先于过期 410，对象暂不可用 503。
4. 200 全件或 206 单段，HEAD 忽略 Range，越界 416，畸形或多段返回全件。核对 Content-Type、Content-Length、Content-Range、X-Image-State 和 X-Content-SHA256。部分断流可从已写偏移续传，最多三次 GET。按块写入实例私有随机目录的独占 .part，增量计算 SHA-256。校验长度、摘要、签名和容器结构后以 0400 原子改名。PNG 核对块长度、CRC、IHDR、IDAT 和 IEND，JPEG 支持 SOF0/1/2，检查帧尺寸、扫描头和结尾。仅检查容器，不解码像素。路径来自 Host，原文件名、凭据及下载能力不进入适配器输入。
5. GO 前和 open 后 start 前逐件 HEAD 重验，群另经两次群许可。start 前重新打开核对本地文件类型、链接数、权限、长度与摘要。探测和 Session 均须具备 images。缺能力时返回 FAILED / IMAGES_UNSUPPORTED，触发人在频道 read 看到中文提示。中途失权按群规则撤销。停止不明保留 recovering 槽。材料在执行退出路径清除，强杀残片由同根单写者下次启动清除。

## 输出和恢复

- 两条适配器路径使用可选的 SPI `End.image={attempt,mime,bytes:Uint8Array}`，仅限 completed，text 必须为空。每轮至多一张，大小同输入。OAR 0.147.0 可控 Runtime 在当前根 Session 已归属 prompt 的同 span 发送 `aiclaw/output-image.v1` 原生帧，native 使用相同结构。核对当前 attempt、根 turn 结束和证据。直连由原执行器提交同一 RunKey 和结束证据。输入图片通过 OAR prompt 的 images 或 SPI Input.images 交付。拒绝路径、额外字段、非图片、错误 attempt 和不合法容器。该扩展仅验证可信本机适配器。
- 输出字节经有上限的执行器 IPC 交 Host，作为 0400 独立文件和 outbox 持久化。文件名由 deliveryId 和 runId 派生。重投只使用本机账本，按 O_NOFOLLOW 和普通文件、单链接、权限、长度及摘要检查，并持有同一文件描述符上传。每个出站请求带插件 Bearer、`X-AIClaw-Protocol: aiclaw.mock.images.v1` 和 `X-Trigger-Digest`。
- `PUT /api/v2/mock/plugin/runs/{runId}/image-result` 携带 X-Connection-Epoch、Content-Type、Content-Length 和 X-Content-SHA256。沿用 #554 整件上传、错误处理、并发与配额、60 秒超时、一小时暂存及 72 小时发布 TTL，文件与 Markdown 分型。登记前再次授权。200 返回 `{runId,mime,attachmentId,byteSize,contentSha256,stagedExpiresAt}`。同 run 只接受同类型、长度和摘要的重传。
- `POST /api/v2/plugin/runs/{runId}/result` 在原 connectionEpoch 字段旁发送 `{"state":"COMPLETED","result":{"kind":"IMAGE","body":{"attachmentId":"…"}}}`。只接受对应 run 的输出图片引用。摘要为 UTF-8 的 `COMPLETED\nIMAGE\n{mime}\n{byteSize}\n{contentSha256}` 的小写 SHA-256。POST、重试和有权的刷新共用单条 SQLite 终态记录、回复 ID 和 seq。已发布时同摘要返回原指针，内容冲突拒绝。读取终稿不再启动执行器。
- 当前有权的原频道成员可持签发的 mock 读者 Bearer 与图片协议头 GET `/api/v2/mock/messages/{replyMessageId}/attachments/{attachmentId}/content`，按消息、对象、实例、房间、频道和成员代次复核。重入后旧席位与新席位均无法取回旧图。群旁观者的频道 read 仅含公开终稿和附件元数据，不含私有 runId。准入前已披露的字节无法召回。

受信的同 UID 进程仍能访问该账户文件。该机制限制协议和 Host 自身的文件读取行为，无法隔离恶意本机包。生产服务、客户端、真实框架能力和跨端映射仍待另行签认。
