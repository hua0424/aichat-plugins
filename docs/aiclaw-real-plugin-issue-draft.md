# Issue 草稿：实现 AIClaw 真实插件与 Host agent 适配器

关联伞仓 #535、已交付的 #543 夹具与 #544 Server V2，及插件文档 PR #142。目标是让同一个真实 Host 使用冻结的 Server V2 接收授权投递，经一次执行得到唯一结果，并支持第三方按公开 SPI 接入。

## 范围

- 实现 [V2 对接](aiclaw-server-v2-design.md) 的实例登录、投递/收据、profile 配置锁、执行许可、单槽、恢复、历史、附件读和终态 outbox。实现 [适配器 SPI](aiclaw-host-adapter-design.md) 的显式加载、版本校验、二元地址、框架发现与本机默认选择、能力探测和同一执行状态机。
- 内置固定 OAR 0.147.0 包装，验证实际 Codex/OpenCode 版本和本机完整控制。交付 [作者最小例](aiclaw-host-adapter-quickstart.md) 的 npm SDK 类型及无 OAR 依赖的 echo；第三方直接走 Host SPI。
- 按 [验收规格](aiclaw-server-v2-verification.md) 先跑同一个 mock Server 和两类适配器契约，再跑真 Server 双副本、真实插件进程故障注入、真实 Codex/OpenCode 和目标系统取证。记录支持矩阵、失败边界和可复现证据。
- 冻结协议内交付现有终稿与状态。实时文字/工具、同轮问答、发起人取消及图片体验当前只实现本地接口与隔离验收。上线门槛见 [交接](aiclaw-server-v2-handoff.md)，首发仅私聊，完整 Markdown 结果附件须等 Server、插件和 HuLa 签认、实现与跨端验收。群启用须有主人预设准入。

## 验收

- 两条路径共享 mock Server、transport、ledger 和 GO。重复投递、断线、结果重试、运行崩溃及尝试切换适配器时，原 delivery 至多一次 prompt，最多一条终稿。无终止证据持续占槽，确证停止后才可处置原会话。
- 可选能力按版本探测，echo 纯文本通过。Codex 同轮原请求回答在本机验收；OpenCode 原生 host 问答关闭，通用工具若将来启用须另有会话级实测。配置漂移、未验证权限或损坏媒体不送 prompt。
- 固定记录源码与包版本、平台和框架版本、请求关联、授权围栏、各调用计数、回合终态及进程证据。另列静态验证、可重复 mock 结果和真机结果。

## 交付对照

| 需求 | 设计章节 | 验收 | 待确认人 |
| --- | --- | --- | --- |
| 本机默认选择、原会话锁与升级/恢复 | [框架发现与本机默认选择](aiclaw-host-adapter-design.md#框架发现与本机默认选择) · [作者配置](aiclaw-host-adapter-quickstart.md) | [双 Codex 默认路由](aiclaw-server-v2-verification.md#双-codex-默认路由) | 插件和测试确认配置原子写、跨平台恢复及调用计数 |
| 公开 SDK 最小权限及 Server 围栏 | [本机边界](aiclaw-host-adapter-design.md#第三方包与-host-信任边界) · [Server 证据](aiclaw-server-v2-design.md#第三方-host-的-server-信任边界) | [信任边界验收](aiclaw-server-v2-verification.md#信任边界验收) | 插件和安全审查人确认同账户信任及凭据处置，Server 和插件确认历史/错误 schema、容量和披露边界 |
| 首发私聊完整 Markdown | [最小扩约](aiclaw-server-v2-design.md#首发-markdown-结果附件最小扩约待跨端签认) | [首次对外开放验收](aiclaw-server-v2-verification.md#首次对外开放验收) | Server、插件、HuLa 签认并实现，测试完成双副本和跨端验收 |

冻结协议的独立回环 mock、双 Codex fake、SDK/SPI 及附件扩约草案夹具可先行。完整 Markdown 私聊的单步整件上传为待确认建议，和 #545 分段方案的协调状态见 [交接](aiclaw-server-v2-handoff.md#结果附件协调状态)。首次对外开放须通过三方签认、实现与跨端验收，并验证 Server 群门禁。首发容量聚焦结果附件单件/存储配额及历史响应体大小。
