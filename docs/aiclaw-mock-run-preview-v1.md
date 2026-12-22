# AIClaw 插件与回环 mock 增量协议 v1

对应 [#555](https://github.com/huaaichat/aichatoverview/issues/555)。正文增量、公开思考摘要和工具进度是同一个 run 的临时投影。原有 INLINE 和 [Markdown 附件 v1](aiclaw-mock-markdown-result-v1.md) 负责承诺、持久化、重试和发布完整终稿。

## 协商

- 协议标识为 `aiclaw.mock.run-preview.v1`。Host 仅在实例显式配置 `"mockRunPreview": true`，且 origin 为 `127.0.0.1` 或 `[::1]` 时，在原登录 POST 加 `X-AIClaw-Run-Preview` 请求头，值为协议标识。
- mock 启用预览且收到精确标识时，在登录响应的 `capabilities.runPreview` 返回 `{"protocol":"aiclaw.mock.run-preview.v1"}`。登录令牌及其 WS 票据携带同一能力。重登重新协商。
- 任一环节未启用或版本不符，Host 只提交现有终稿。运行还要求适配器声明、探测和已打开会话三处都具备对应 SPI 能力。能力可按 `textDelta`、`thinkingSummary`、`tools` 独立声明。读者 GET 也使用自己的协议头和测试真人令牌。

## 插件 WS 帧

沿用 `{v:2,type,requestId?,payload}` 外壳及已认证的插件连接。新帧的 `payload` 公共字段为 `protocol`、`runId`、`connectionEpoch`，值必须匹配当前令牌、run 归属及 socket 代次。字段名和事件类型区分大小写。

| 方向 | 类型 | 其余字段 |
| --- | --- | --- |
| Host → mock | `mock.preview.update` | `seq` 和 `event`，或唯一的 `fallback: true` |
| Host → mock | `mock.preview.fence` | `through`，最后尝试发送的 `seq`，外壳带 `requestId` |
| mock → Host | `mock.preview.fenced` | 外壳回显 `requestId`，payload 仅使用公共字段 |

`seq` 从 1 开始，连续递增，按 run 独立编号。`event` 仅允许下列字段。

| `kind` | 数据 |
| --- | --- |
| `text_delta` | `text`，属于回复正文，按顺序追加 |
| `thinking_summary` | `text`，框架明确公开的摘要 |
| `tool` | `call` 为本轮工具编号，`phase` 为 `start`、`end` 或 `failed` |

SPI 的 `seq` 在受管执行器内处理。重复序号保留首次结果，有限乱序等候缺号，过滤后再为可见事件连续编号。`messageId`、原生工具 ID 只在执行器内用于关联。按同一正文来源衔接跨帧的 UTF-16 代理对和 CRLF，将 CRLF 转为 LF。孤立 CR、坏代理项、开头 BOM、无法补齐的尾部或缺号使预览退化。

SPI 只接受带 `visibility: "public"` 的 `thinking_summary`。OAR 0.147.0 的 `reasoning` 通用事件同时承载摘要或原始文本，Host 只接受经本机显式装入的 Runtime 通过根会话、匹配 prompt span 发送的 `aiclaw/public-thinking-summary.v1` 原生帧，读取 `native.visibility === 'public'` 和 `native.summary`。可控 Runtime 使用公开的 OAR kernel 构造该帧。真实框架的公开摘要映射需要各自验证。OAR 的公开正文和工具生命周期按同一根会话和 turn span 筛选。缺少可核对的 span 时回到终稿，正文只接受无 phase 或 `final_answer`。业务问答由 #556 承接。

工具投影使用 Host 生成的本轮编号及固定状态。原生工具名、标签、调用 ID、参数、输出、错误详情、内部推理和问答字段均被排除。执行器进程只收到现有受限环境。Host 另外对声明为公开的字段筛查当前实例和登录凭据及常见凭据标记，匹配时使预览退化。显式公开字段由受信任的本地适配器负责分类，通用文本筛查无法识别未标明的任意凭据格式。协议样例与黑盒使用合成标记。

## 真人读取与终稿

`GET /api/v2/mock/runs/{runId}/preview` 使用 `Authorization: Bearer {模拟真人令牌}` 和 `X-AIClaw-Run-Preview: aiclaw.mock.run-preview.v1`。响应使用 `Cache-Control: private, no-store`。mock 在每次 GET 复核目标实例、房间、成员代次、屏蔽和撤权。

- `{"runId":"run-1","state":"preview","events":[...]}` 返回从 1 开始的完整连续前缀。事件为展平形状，包含 `seq`。收到乱序但缺前缀时暂存，补齐后才能读取对应事件。客户端可用任意轮询间隔读取，无逐读者待发队列。
- `{"runId":"run-1","state":"fallback"}` 清除暂态投影，继续等同一 run 的终稿。额度到顶、坏编码、本机缺号、fence 发现缺号或预览过期都可触发。协议未启用时可读到空前缀，直至常规终稿提交。
- `{"runId":"run-1","state":"terminal","final":{...}}` 返回已有终稿指针和对应的 `text`（INLINE）或 `attachment`（Markdown FILE 元数据）。`FAILED`、`CANCELLED` 或 `NO_REPLY` 返回终态且无 `replyMessageId`。客户端用同一 run 更新同一回复，终稿替换所有暂态。附件沿用 v1 授权 GET 并核验完整字节。

读者失败使用现有 JSON 错误外壳。缺失、错误或插件令牌返回 `401 UNAUTHORIZED`。非 GET 返回 `405 METHOD_NOT_ALLOWED`。真人协议头缺失、重复或版本不符返回 `400 INVALID_ARGUMENT`。不存在、跨房、代次错误、停用实例、屏蔽或撤权均返回 `404 RUN_NOT_FOUND`。客户端收到授权失败后清除本地投影。已在撤权前交给读者的字节无法收回。

## 缓冲与退化

- 执行器每轮最多处理 48 个 SPI 序号，单个序列化的可见 `event` 最多 2048 字节，超限发一次退化标志。Host 同时最多跟踪 16 个增量 run。WS `bufferedAmount` 超过 65536 字节时丢弃可见帧，下一帧或 fence 可暴露缺口。IPC 有每轮发送数量上限，Host 不重放历史帧。
- mock 对每轮保存最多 48 个事件、98304 个事件 JSON 字节，同时最多保存 32 轮，共 1536 个事件、3145728 个事件 JSON 字节。元数据占用另计。运行首帧起 125 秒后清理，在读写或 fence 时收集过期项。额度耗尽时该 run 只等终稿。
- 同一 mock 进程保留仍有权的连续前缀。换连后 Host 只发当前代次的后续事件，丢失部分最终收敛到终稿。Host 重启沿用既有持久账本恢复。mock 重启清除暂态缓存，已落盘的终稿保持可查询。预览不会触发 prompt、终态提交、恢复重跑或创建消息。
- Host 在最后一个增量之后先持久化完整终稿，再通过健康连接作一次 fence，最多等 250 毫秒后继续 outbox 提交。mock 用 `through` 检查完整前缀，包括最后一帧。fence ACK 只代表 mock 处理到该边界。读者慢、fence 丢失或换连时，完整终稿仍具有优先权。
- mock 忽略坏帧、不匹配的角色、协议、归属和连接代次，以及终态后的全部增量。插件通道无需逐条 ACK。终稿发布时立即释放暂态事件，重复 POST 或 query 仍沿用原有幂等规则。单独的读者路由和 WS 类型限于回环 mock。

[正反样例](../tests/fixtures/aiclaw-mock-run-preview-v1-examples.json)由 `node scripts/validate-aiclaw-mock-run-preview.mjs` 复跑。[双适配器验收与独立消费示例](aiclaw-host-preview-acceptance.md)。
