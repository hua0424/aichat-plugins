# Issue 草稿：实现 AIClaw 真实插件与 Host agent 适配器

已开 [#552](https://github.com/huaaichat/aichatoverview/issues/552)，关联伞仓 #535、#543 夹具、#544 Server V2 及插件文档 PR #142。同一个 Host 通过冻结 03 对接独立回环 mock，接收授权投递并执行一次，第三方通过公开 SPI 接入。

## 范围

- 实现 [V2 对接](aiclaw-server-v2-design.md) 的实例登录、投递/收据、profile 配置锁、执行许可、单槽、恢复、历史、输入附件读和终态 outbox。实现 [适配器 SPI](aiclaw-host-adapter-design.md) 的显式加载、版本校验、二元地址、发现与本机默认选择、能力探测和共用执行状态机。
- 内置 OAR 0.147.0 包装器，以注册进 OAR 的可控 fake 验证包装入口；交付 [作者最小例](aiclaw-host-adapter-quickstart.md) 的 SDK 类型及零 OAR 依赖的直连 echo。
- 独立回环 mock 提供冻结 03 的 HTTP/WS、合成身份、可控时钟及故障注入。实时文字/工具、同轮问答、发起人取消及图片体验依各自设计进行本机隔离验收。
- [插件/mock Markdown 结果附件 v1](aiclaw-mock-markdown-result-v1.md)单独交付协议和离线校验，#552 可先完成 INLINE。后端重构完成后再处理实际映射、双副本和跨端上线验收。[交接](aiclaw-server-v2-handoff.md)

## 完成门槛

- 两条路径共享 mock Server、transport、ledger 和 GO。未持久化 runId 时零 prompt；重复投递、回执/终态响应丢失、换连和崩溃恢复后，同一投递最多一次 prompt、最多一条回复；缺停止证据保留原槽。
- 两个可用 Codex 实现按[默认路由矩阵](aiclaw-server-v2-verification.md#双-codex-默认路由)验证发现、选择、配置原子保存与会话锁。可选能力按版本探测，echo 纯文本通过；配置漂移、未验证权限及坏媒体零 prompt，并覆盖跨实例访问、撤权、最小环境及 IPC。
- [共用验收](aiclaw-server-v2-verification.md#双适配器共用契约)从干净环境用固定版本、夹具和命令可复跑。记录请求关联、授权围栏、调用计数、终态及进程证据，区分静态校验与真实插件进程执行。Server 侧完成依据为独立 mock，生产首发执行独立的[上线门槛](aiclaw-server-v2-verification.md#首次对外开放验收)。
