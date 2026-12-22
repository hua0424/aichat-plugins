# 回环原发起人取消 v1

仅用于 Linux 合成测试。沿用 [questions v1](aiclaw-mock-questions-v1.md) 的合成读者、原成员代次与活动连接检查。启用 questions 的回环 Host 另行显式配置 mockRunCancel（serve 用 mockHost.runCancel）。登录加 X-AIClaw-Run-Cancel，双方确认 capabilities.runCancel.protocol 为 aiclaw.mock.run-cancel.v1 才可使用。冻结 V2 不增字段或控制权。

原发起人用自己的模拟真人 Bearer 和同版本头 POST /api/v2/mock/runs/{runId}/cancel，Content-Type 为 application/json，唯一请求体为 {}。无凭据 401，越权、非真人、撤权或跨代 404，伪造参数 400，未协商、已终结或无法接管的运行 409。无真人发起人的任务拒绝。主人身份不授予代理权。

mock 以 requestId 关联原 socket，在派发前和答复前复核。mock.run.cancel 的 payload 精确包含 protocol、connectionEpoch、runId、deliveryId、triggerUserId。Host 核对本地绑定后回复 mock.run.cancelled，payload 为 protocol、connectionEpoch、runId、status。202 表示已持久记录取消意图，HTTP 返回 {"state":"accepted"}。重复请求不重复调用。409 表示不可受理。任何超时都不授权自动重发。取消不携带进程或本机处置参数。

排队时封住 GO，打开中阻止 prompt，运行中只向原执行单元请求中断并关闭题卡。受理后仍占槽，直至可证明未开始或原回合已结束且单元无遗留工作。自然完成可先胜出，只有终态证据确定后才提交结果。原题卡按 interactionId 取消仍使用 questions v1。查询、停止取证与本机命令彼此独立。

[正反例](../tests/fixtures/aiclaw-mock-run-cancel-v1-examples.json) · [校验器](../scripts/validate-aiclaw-mock-run-cancel.mjs)
