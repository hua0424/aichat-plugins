# AIClaw 回环业务问答 v1

对应 [#556](https://github.com/huaaichat/aichatoverview/issues/556)。本协议限插件与独立 mock。冻结 03 的 trigger、receipt、心跳、查询、历史和终稿格式沿用 [V2 设计](aiclaw-server-v2-design.md)。[正反样例](../tests/fixtures/aiclaw-mock-questions-v1-examples.json) 可用 `node scripts/validate-aiclaw-mock-questions.mjs` 离线校验，进程命令见[验收记录](aiclaw-host-questions-acceptance.md)。

## 协商和本机 SPI

- 仅实例配置 `mockQuestions: true` 且 origin 主机为回环 IP 时，Host 登录加 `X-AIClaw-Questions: aiclaw.mock.questions.v1`。mock 显式开启后以 `capabilities.questions.protocol` 回同一版本。缺项或版本不符时禁用扩展。预览独立协商，超出其事件、字节或并发预算仍能读取问题。
- SPI 1 的框架声明、探测与 Session 增加可选 `questionMode`。缺省和能力不一致时按 `unverified` 处理。`same_run` 还要求三处都有 `questions` 能力且 Session 有 `answer`。受信 OAR Runtime 模块可导出 `questionMode`，默认 Runtime 保持未验证。仅协商成功的同轮路径开启 `userQuestions: "host"`，核对安装声明和实际方法。
- `next_message` 由已结束的 `completed.requiresNewMessage: true` 明确触发。可控 OAR 通过本轮 `aiclaw/next-message.v1` 根帧声明。Host 在完整终稿附上“请发送一条新消息继续。本轮已结束。” 新消息必须另走投递、收据、GO。普通问句照常交付。
- 仅接收已关联 RunKey 的结构化 `question`，执行器按原生请求 ID 去重并生成随机 interactionId。OAR 用根 Session、prompt 的 inputId 和 span 过滤其他轮次和子代理，通过 `appRequestKind`、`userQuestionOf` 读取请求，序号字符串映射选项 label，原 Session 的 `answerQuestion` 只调用一次。完全控制由本机配置准入。显式 `approval` 导致停止及 `FULL_ACCESS_REQUIRED` 诊断。若无终止证据继续占槽。
- 每轮最多 16 个不同请求，每卡 1–8 题、题组 JSON 最多 16384 UTF-8 字节。每题为 `id,text,multiple,freeText,secret`，可选 `options,optional`。ID 和选项值为 1–64 位英数字、下划线或连字符，排除 Object 原型属性。选项 1–16 个，值、标签分别唯一。纯文本需 freeText 且单答。文本、标签均为非空白合法 UTF-8，每项最多 2048 字节。拒绝 secret 非 false、额外字段以及明显的密码、令牌、凭据类提示。自然语言过滤只覆盖明定模式。题组非法时收敛为 INVALID_QUESTION。
- `answered.values` 按题 ID 给 `{selected:[值,…]}` 或 `{text:字符串}`。单选恰好一项，多选非空且不重复。自由文本或“其他”需 freeText，选项与文本互斥。仅 optional 可省略或交空对象。缺必答、未知字段、空白和超限均整批拒绝。卡片期限按执行器本机时间计，默认 60000 ms，SPI 可设 1–90000 ms，仍受原 120 秒执行预算约束。

## 模拟真人 HTTP 与 Host RPC

真人请求携带上述协议头与独立的 Bearer 读者令牌。令牌绑定投递、真人 ID、身份类别和成员代次。mock 在向当前 Host 分派前及返回前复核发起人、实例、原成员代次、双向屏蔽和撤权。拒绝主人代答、替人取消、机器人、其他运行和旧代令牌。响应均用 `private, no-store`。

| 请求 | 语义 |
| --- | --- |
| GET `/api/v2/mock/runs/{runId}/questions` | 200 返回 `{state:"active",cards:[…]}` 或 `{state:"terminal",cards:[]}`，卡含 interactionId、expiresAt（Unix 毫秒）、questions。每次查询活动 Host，mock 不保存题卡。 |
| POST 同路径 | application/json，最多 32768 字节，字段仅 `action:"answer",interactionId,answer` 或 `action:"cancel",interactionId`。202 表示已受理。取消仅限自己的活动待答卡。 |
| 错误 | 400 格式或答案错误，401 无身份，404 无资格，405 方法错误，409 无活动调用、已领取、过期或未协商，429 同时在途已达 64，503 RPC 超时或失败。响应丢失时重新查询，不自动重写。 |

WS 使用 v2 信封和唯一 requestId，mock 下发 `mock.questions.request`，payload 包含 `protocol,connectionEpoch,runId,deliveryId,triggerUserId,input`。input 为上述提交体或 `{action:"read"}`。内部 `{action:"revoke"}` 仅由 mock 失权监测发送。Host 回 `mock.questions.response`，含 `protocol,connectionEpoch,runId,status` 及读取时的 cards。mock 按当前 socket、epoch、令牌、run、requestId 匹配，等待最多 3 秒。

Host 在原槽上切换 waiting_input，冻结查询仍为 RUNNING。首次有效提交同步领用题卡，先落盘 accepted 再走原执行器的带 RunKey IPC。执行器再次检查状态、请求和时限。written 仅表示写出，confirmed 要求适配器有消费证据。未知写回记录 unknown。重复、冲突和迟到提交均无法再次领取。持久化记录仅含随机交互 ID、状态和固定诊断，题卡与答案均不进历史、预览或日志。

真人客户端重连和 WS 换连可重查仍存活的卡。撤回、超时、取消、撤权、原调用终结或丢失时关闭。失权监测间隔 100 ms，断网期间禁止分派，重连后再次处理。原调用丢失、GO 后重启或终止不可证进入 recovering，保槽且禁止补发。只有受管进程停止和本轮终态证据均成立才释放并沿用 INLINE 或 Markdown outbox。
