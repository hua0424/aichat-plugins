# Server V2 交接与决策

开发入口为 [Server V2 详设](aiclaw-server-v2-design.md)，先按 [验收规格](aiclaw-server-v2-verification.md) 复用 [V2 正反样例](../tests/fixtures/aiclaw-server-v2-examples.json)。原 0.3.5 历史稿（详细设计、二审交接、旧契约与旧校验器 `validate-aiclaw-contract.py`）已于 `#584` 清理，留存于 Git 历史 `a4b6784e`。真实插件与双适配器完成门槛已归并至 [双适配器共用契约](aiclaw-server-v2-verification.md#双适配器共用契约) 与 [双 Codex 默认路由](aiclaw-server-v2-verification.md#双-codex-默认路由)（原 `#552` 历史草稿 `aiclaw-real-plugin-issue-draft.md` 已于 `#584` 清理，留存于 Git 历史 `a4b6784e`）。旧稿的 T 编号与伞仓 04 独立。

## 固定版本与差异

| 来源 | 本次核对 | 对插件的影响 |
| --- | --- | --- |
| 伞仓 master / 附件 c7d51e4b | 2026-12-12 只读查询远端 master 为 `c7d51e4bfe6a857506415366115eb0213e4fa5ed`，与附件固定头相同。GitHub 原文件与本地同提交 Git blob 内容 SHA-256 均为 `3be911c6f2ad3e5bf5e69c7dde79ccd791d723c11952e2755d06d29d38a0acac`。 | 03 无版本差异；按路线 A 极简 V1 和 §2.4、§4–5，结合 01 首次许可以及 04 T05–T10。 |
| HuLa-Server #544 / PR #140 | 合入 `54cfd789280db0e0aa8a425f5aaf808afd02f18e` 与复审 `cf4bbc1add82f1f4c1928b6c36896af0e841451e` 的 Git tree 都是 `19935816eef17fd6e6b4a2e640b3522e09ea007b`，读后者本地干净检出。 | 实现补全了 03 未列出的精确 frame payload、状态字段、请求回显规则和错误映射。 |
| #543 / PR #550 | 固定夹具 `d466338098a59747b430a5d1a205c2fc7ff9ff70`、合入 `7407dfaa717c204e96af1879fdc496c3c2243e85`、现 master 的 `tools/plugins-mock` tree 均为 `373d70e37e4b6ac59722acb5b7133967c0cf7ad7`。 | HEAD+Range 旧自检期待 206/Content-Range，#544 和 03 为 200/全长/无正文。反向 ping 及其 requestId 是夹具对 mock 插件的额外回归，#544 正向保活 pong 没有 requestId。history item 是夹具投影，不能据此推定 Server 已冻结共用 schema。 |
| 插件工作区与附件 | 插件 Git HEAD `7047d9ba8a9887d3d6df6214b96ddf0c0a51db76`。review.zip 内 15 个归档文件经 SHA256SUMS 检验通过，当时工作区四个 0.3.5 docs 文件与 candidate 相同（后于 `#584` 清理，留存于 Git 历史 `a4b6784e`）。 | V2 当时只新增设计、验收和样例，README 指向新入口，保留历史原版。 |

来源 [03 固定版](https://github.com/huaaichat/aichatoverview/blob/c7d51e4bfe6a857506415366115eb0213e4fa5ed/docs/design/aichat-v2-refactor/03-api-ws-plugin-contract.md) · [01](https://github.com/huaaichat/aichatoverview/blob/c7d51e4bfe6a857506415366115eb0213e4fa5ed/docs/design/aichat-v2-refactor/01-architecture.md) · [04](https://github.com/huaaichat/aichatoverview/blob/c7d51e4bfe6a857506415366115eb0213e4fa5ed/docs/design/aichat-v2-refactor/04-implementation-verification.md) · [#543 源码](https://github.com/huaaichat/aichatoverview/tree/d466338098a59747b430a5d1a205c2fc7ff9ff70/tools/plugins-mock) · [#544 合入树](https://github.com/hua0424/HuLa-Server/tree/54cfd789280db0e0aa8a425f5aaf808afd02f18e/aichat-server-v2/src/main/java/io/huaaichat/v2)。

结构查询在插件 master 与 #544 复审头索引上执行，查到 `AiclawTasks`、`AiclawInstances`、`AiclawHistory`、`ChatRoutes.pluginRpc`、`AttachmentsController.pluginContent` 与插件 `DriverDescriptor/FakeDriver`，核对 coverage 后读实际实现。补读 `DirectRoomsController` 的消息形状、私聊/群的任务边界，以及 `WebSocketListener` 的 v2 解码、首帧、认证错误和保活。Server 端点的隐式字段、额外业务行为及团队需确认的产品方案在详设中标明。

## 主人已裁定的适配器边界

首期内置 OAR 复用其已适配框架。未进入 OAR 的框架与希望直接接入的作者可仅依赖 AIClaw 公开本机 SPI；Host 只维护一套执行、会话和终态流程。该决定取代 0.3.5 §6、§6.1 和原 V2 的 OAR-only 假设。SPI 独立版本化，冻结 Server 03 及样例保持原契约。实时字、工具、同轮问答和发起人远程取消仅做内部契约及隔离验收。OpenCode 原生 host 问答在固定 OAR 版本被拒绝，不能由通用能力宣告推定同轮可用。[适配器详设](aiclaw-host-adapter-design.md) · [作者最小接入](aiclaw-host-adapter-quickstart.md)。

## 已能直接定案

- `trigger.message` 来自同形消息投影并移除 clientMessageId；`RECEIVED`/NOT_FOUND、回显 requestId、快照字段及 8s RPC 用 #544 实现，附件 HEAD+Range 用 200。可以立即编写对应 mock，无需等待新协议评审。
- `frameworkSessionRef` 是本机不透明的稳定会话引用，绑定时即分配，真实 nativeRef 由所选适配器建立 Session 后取回。`frameworkSessionRef` 不进入 ACK/结果，只通过历史 sessionRef 暴露。nativeRef 取证失败继续保槽并报告 UNKNOWN，不发送原 prompt。配置版本仍偏低时 fail closed，诊断和零启动可以先做。
- 终态以 Server 唯一事务为准，UNKNOWN 是非终态；不跨成员代次交付。正式终态、附件最大字节和认证预算都能先写成回归。0.3.5 的旧 validator 仅校验历史文档，不能放入 V2 校验目标。

## 主人已裁定的发布范围

- 首次对外开放私聊，必须同时交付超过 256 KiB 的完整 Markdown 回复附件。CRLF→LF 后严格按 UTF-8 计数，262144 字节仍 INLINE，262145 字节起走附件。
- 群聊保持关闭。私聊首发前，Server 群门禁须在双副本覆盖邀请、加入、存量成员 @ 与旧交接，验收私聊可用和群零投递。群开放另须主人预设群准入验收；其余体验随各自扩约推进。
- 03 保持冻结。最小结果附件扩约由 Server、插件和 HuLa 签认，完成三方实现并通过验收后才能首次对外开放。本轮插件侧使用冻结 03 与[固定附件协议](aiclaw-mock-markdown-result-v1.md)进行独立 mock 验收。

## 待签认及能先做的工作

| 谁决定 | 待决项 | 不依赖其决定的工作 |
| --- | --- | --- |
| Server + 插件 + HuLa | 签认 Markdown 结果附件的能力声明、单步整件上传或协调中的分段上传、结果引用、终态摘要编码、当前授权围栏、错误和配额、保留/回收期、下载和客户端展示。 | 验证冻结 INLINE 字节边界、终稿落盘；按扩约行为向量做 mock 字节、并发、恢复与撤权测试。 |
| 主人 + Server + HuLa | 落实并验收主人预设群准入；逐项扩约频道、配置、重置、发起人取消、同轮问答、主动联系人/发消息/图片、实时流。忙时维持未执行，签认 FAILED/RUN_BUSY 和文案。 | 测本机槽、禁止忙时重置、配置快照、原发起人归属；隔离环境验证冻结 03 群投递。 |
| 阿杰 + Server/插件/前端 | 批准历史真实 Session/record item、游标错误、未知 session 的 HTTP 映射；决定 profile 永远落后、附件不可读、无原始终稿且有停止证据时的对外失败码、重试期限和文案。运行期撤权是否增加已准入 STOP 通知一并明确。 | 测最小成功分页、隔离/脱敏、低版本不给 GO、UNKNOWN 与本机恢复；错误投影先用固定测试断言。 |
| #543 维护方 + 阿杰 | 校正 HEAD+Range 夹具，更新固定证据；明确反向 ping 属夹具探针。 | 对向 mock 按现行 Server 正向保活和 HEAD。 |
| 插件 + 测试 | 锁定 OAR 及原生版本，验证公开 SPI 显式加载、无 OAR 直连、OAR Runtime Registry、Codex 原生同轮、OpenCode 会话级能力和 Windows Job/POSIX 进程树证据，使用隔离数据根与实例；真实后端重构完成后再对接双副本、Windows/Android/H5、T10 负载和前端验收。 | 同一个 mock Server 和双适配器契约、事务边界强杀与零 prompt、连接恢复/超时/双实例、静态样例。 |

[双适配器 #552](https://github.com/huaaichat/aichatoverview/issues/552)以独立回环 mock 为本轮执行门槛。附件协议独立交付，#552 可先完成 INLINE。插件和测试负责 [原子配置保存、固定包版本与最小环境](aiclaw-host-adapter-design.md#加载寻址和配置锁)。首发仍须 Server、插件和 HuLa 签认并交付完整 Markdown，完成双 Pod 和三端实测，由 Server 和 HuLa 同时验收私聊可用与群零投递。首发容量聚焦 [结果附件单件/存储配额及历史响应体大小](aiclaw-server-v2-design.md#历史与容量扩约待签认)。

## 结果附件协调状态

[#545](https://github.com/huaaichat/aichatoverview/issues/545) 仍开放，公开验收依据冻结 03 与现行最终回复。本次查见 Server 对阿杰增补稿（SHA-256 `dda743a98affe89ef32ec54ac8cfa86bf173c35140f55fd05c5cb18de101446d`）的有条件签认记录，记录载明复算附件正文一致。Server 认可 A1–A4 分段、持久偏移及独立封存的方案，也认可 D4 同一引用、摘要与唯一发布。该记录不足以确认三方定稿、实施授权、保留/补交承诺或结果附件实测。当前可见 #544 具备真人单步流式输入附件、插件授权读取和 TEXT 唯一终态，结果附件写入尚需扩约。

本轮插件按 [Markdown 结果附件 v1](aiclaw-mock-markdown-result-v1.md)实施 mock，固定单步流式整件上传及整件重传。插件自行维护该协议，三方签认和真实双副本属于后端重构完成后的生产工作。#545 的分段、持久偏移和封存用于届时比较差异。

## 证据状态

- 历史证据：#543 固定头 Node 24 和 Windows 独立自检，#544 合入前隔离双副本完成 T05/T06/T07/T10 撤权。检索时 #543/#544 均关闭、#545 开放。旧证据覆盖 mock 插件及 Server，不计作真实插件/OAR 验收。[#543 签认](https://github.com/huaaichat/aichatoverview/issues/543#issuecomment-7621511372) · [#544 签认](https://github.com/huaaichat/aichatoverview/issues/544#issuecomment-7642984030) · [#545](https://github.com/huaaichat/aichatoverview/issues/545)。
- 任务 27 静态验证：核对固定版本、归档和工作区历史文件，解析 V2 样例并检查方向、请求关联、正反状态、UTF-8 上限、重复摘要、附件长度/头、相对链接及差异空白。32 个 WS 帧、13 个 HTTP 用例、7 个摘要/长度向量通过静态校验，新增文档链接检查和 `git diff --check` 通过。样例是独立的契约输入输出向量。
- 本次发布范围更新的静态验证：JSON 解析、7 个冻结结果向量、3 个扩约字节向量、13 条相对链接和四个 V2 文件的空白检查通过；四个 0.3.5 历史文件的更新前后 SHA-256 一致。
- 待验证：对向 mock、OAR 包装和直连实现尚需编码；真实插件进程强杀、OAR 会话证据、双 Pod 终态并发、真实附件存储、三端界面和 T10 压测/回退均需独立执行证据。此次仅编辑文档和测试规格。

- 适配器设计修订核对了 OAR 0.147.0 固定源码的公开导出、注册表、安装能力、Session、原请求回答与停止语义。TypeScript 签名和 echo 示例已通过严格类型检查，独立执行验证 echo 输出、媒体和恢复拒绝、取消及关闭。双适配器 mock、真实框架能力和进程取证为实施验收。
