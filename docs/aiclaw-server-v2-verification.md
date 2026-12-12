# Server V2 契约验收规格

从 [V2 详设](aiclaw-server-v2-design.md) 开始。加载 [样例集](aiclaw-server-v2-examples.json) 时校验 protocol 与 contractCommit；样例 `wire` 项生成实际帧，`http` 项生成实际请求，`resultVectors` 按 recipe 生成正文。每个测试使用新数据根及随机回环端口，重启类场景只重用本场景数据根。测试用票据和实例密钥为专用哑值。测试规格和样例为静态交付。

## 对向夹具的实施顺序

1. 写回环 mock server，模拟 HTTP session/profile/ticket/results/附件以及独立的 `/ws/plugin`。每个实例维护 token/票/epoch、profile 版本、群/屏蔽及原成员代次、投递原代次和截止、结果账本和房间 seq。窗口用服务端注入时钟，插件时钟独立。复用 #543 固定夹具的时序和投递名称。HEAD、收帧方向和权限以 #544 与冻结契约为准。
2. 用生产进程启动入口注入 Server base URL、WS URL、数据根、可观测时钟和适配器加载配置。mock server 经真实序列化、HTTP 和 WS 驱动生产适配层；切断 socket、扣发单帧、倒置响应顺序、切换 epoch、暂停 server clock、记录 RPC 与 HTTP。把服务端 mock 的权限和记账断言与客户端持久化断言分开。对照 #543 它在 Server 双副本验收中扮演插件，本测试的 SUT 是生产插件。
3. 通过 Host SPI 显式加载直连 fake，并用内置包装接 OAR fake Runtime/Session，暴露可控脚本：排队、输出、工具、终稿、abort 确认、退出父进程仍留受管子进程、nativeRef 延迟/缺失和伪造回调。单独在 fake 侧按 runId/attempt 记录每次调用 Session、resume、prompt、abort 和答复；记录点独立于插件数据库，以免崩溃丢掉反例。全部走真实持久化与 GO，使用可阻塞屏障在指定事务提交前后杀子进程并检查原单元。并发启动两份同数据根的进程检查独占，另用两个实例检查凭据、配置和数据隔离。
4. 在真 #544 双副本跑 Server 互操作和并发提交（相同 Redis/数据库，分别连两个 Pod），在 HuLa Windows/Android/H5 检查可见性，真实 OAR 在 POSIX 与 Windows 验证终止取证及打包。UI/平台用例可在 mock 档先校验端到端消息投影，最终签收需真机。编译/部署涉及工作区实际构建时再用 plugins-compile-deploy。

采证每条包含 case、commit/build、环境和时钟、实例及 deliveryId/runId 的可关联脱敏引用、原/当前连接与双方成员代次、落盘阶段、GO 与 native 调用及终止结论，以及三项计数。统计 `triggerReceivedCount`（通过校验，含重复）、`frameworkStartCount`（进入执行一次，兼容 #543 在 QUEUED 模拟进入即计）和 `resultSubmittedCount`（HTTP 尝试，含 UNKNOWN/重试）；另存实际 `sessionCalls/promptCalls`，用它们断言零重跑。记录 Server run 绑定数、终态事务数、replyMessageId、消息数、seq 和附件响应头；正文、persona 和凭据不进报告。

## T05–T10 测试矩阵

| 门槛 | 输入与故障注入 | 必须观测 |
| --- | --- | --- |
| T05 首次许可 | 通用群内同消息 @ 在线/离线/路由不明实例；丢 S→P trigger、丢 P→S ACK、丢 S→P receipt、重复 trigger；原连 ACK 到 Server 裁决时间恰好 60s 与 +1ms；当前 socket 上重放旧代次 ACK。 | Offline/uncertain/过窗未绑定、旧代次、丢 trigger、丢 ACK 全部零 Session/prompt；丢 receipt 查回并重复投递至多一个 runId、一次 prompt。5s 提示不拦 ACK。旧连接已绑，新连接过窗只读查询同 runId 并用新代次。 |
| T06 长任务与恢复 | 4h 每 60s 共 240 次（从 +60s 起计），暂停至最后心跳 +181s，再恢复；进程不断时断 WS/杀原 Pod、换连接，保持原适配器 Session；按详设崩溃矩阵逐点强杀，含 GO 提交前后、nativeRef 未落、prompt 已调用但无终稿、终稿已落、结果已提交但响应丢失。 | 活任务迁移后同一 prompt 只一次；>180s 仅待确认；无充分证据为 UNKNOWN、保槽、禁止重置；确认已停或持久终稿后按证据收敛。UNKNOWN 后再找到终稿可出现 `1/0/2` 夹具计数，不推断发生补跑。后代仍写盘/无法取证继续占槽。双进程只能一方拿锁。 |
| T06 登录和人设 | 推送、丢推送靠 trigger、反序 profile、数值版本 9→10 与大于安全整数、触发所需版本高于 profile；过期/复用/错频道 ticket、重连控制帧紧跟 close；profile 和票据各给 401。 | 旧轮固定人设，新轮刷新且实际版本≥触发下限；低版本绝不 GO。ready 前无业务；5s 认证窗口、30s 一次性、25s ping；仅 draining 自动迁移，顶号/撤销停自动；401 共享一次重登录，WS auth 最多两次换票，有效 ready 重置。真 Server 的 pong 无需 requestId。忙时第二条同房间消息保留未执行，确认失败码后补 HuLa 文案断言；不同房间可并发。 |
| T07 幂等和历史 | 同 recipe 的 CRLF/LF，UTF-8 262144 和 262145 字节；四正式终态和 UNKNOWN；刷新与主动回传并发、不同摘要、旧 epoch、秒断导致结果响应丢失。主人及非主人查窗口外历史、伪游标、末页、离线/超时/换连、错 requestId/错误响应类型/原 RPC 换 socket。 | 同摘要同指针，异摘要 409，旧 epoch 404，重连重投保持规范正文；COMPLETED 一气泡/seq+1，其他零气泡；冻结 03 的超限 INLINE 请求被拒；首发完整附件路径见下节，两种路径均无 Runtime 重跑。记录仅脱敏白名单、同 requestId 和 socket，游标不可跨查询复用，末页 null。主人历史超时 504、连接中断 503。真实 item/error schema 签认后补跨端断言。 |
| T08 附件 | 投递附件用 GET、HEAD、HEAD+Range、合法单段（含后缀和裁末端）、超边界、畸形/多段、过期整点、错投递/错实例、屏蔽、部分断流、完整件超上限/截断/hash 不符。真机补人类端 1 B/50 MiB/多 1 B、超聊天裁剪仍未到期、离线副本与持久群头像。 | 200/206/416/410/404 及对应各头和字节一致，HEAD+Range 必须是 200、全件长度、零正文、无 Content-Range；416 带 bytes */N；失权与过期不给对象长度；错误字节不上送 Runtime，流式内存有界。持久头像生命周期独立。 |
| T09 三端回归 | Windows login/home 两窗与 IME，Android 真机键盘、Content URI 和后台重连，H5 移动布局、粘贴拖放、双库隔离及配额。真人无权访问任务历史；群员见 BUSY/DONE 和一条最终回复。 | 三端归并一致；文字历史不受附件 LRU 清理影响；删项和废弃依赖清单经客户端验收，插件契约样例从未加载 0.3.5 旧协议。 |
| T10 运行期撤权与负载 | 两小时任务后分别踢触发人、踢实例、屏蔽，继而重入或解封；撤权前后 ACK/附件/心跳/回传/刷新并发，比较已终结和未终结。双副本热点房间与 Outbox，Redis 短时不可用及回退。 | 原成员代次受保护读写被拒，已终态保留且不跨代重投；未完成零新回复，无权限时查询不可用；撤权前已准入的单个在途传输按契约处理。普通 DB 窗口/提交继续，插件不误判在线。记录锁等待、积压峰值与恢复时长、回退证据及基线。 |

T05 例 `drop-ack=1/0/0`、`drop-receipt=2/1/1`、`on-deadline=1/1/1`、`after-deadline=1/0/0`、`old-epoch=1/0/0`、`bound-epoch=1/1/1`。真实测试另外断言迁移中旧 epoch 心跳不会更新 Server 时间、当前 epoch 可继续；对 ACK 各分支分别记录 Server 的毫秒判决。

## 双适配器共用契约

用同一回环 mock Server、原 V2 样例、Host 入口和持久数据格式。参数化适配器地址，分别以独立数据根运行 `aiclaw.oar/codex`、`aiclaw.oar/opencode`（固定版 OAR 包装 + 脚本原生夹具）和 `example.echo/echo`。直连的故障注入用同一 SPI 的可控 fake，保留 echo 为最小正常路径；验证直连模块可在无 OAR 的独立依赖树装载与执行。两个路径共享 T05–T10 适用向量及以下内部契约断言。[适配器详设](aiclaw-host-adapter-design.md) · [作者最小接入](aiclaw-host-adapter-quickstart.md)。

| 用例 | 必须观测 |
| --- | --- |
| 显式装载与锁定 | 未启用包不导入，重复 adapterId、同适配器重复 frameworkId、错误 API 主版本、缺失导出及未知地址均拒绝；不同适配器同名框架按二元地址选择。运行中更新包或配置不改原快照，恢复缺少原包版本时停止执行入口。低 profile、未验证完全控制、原生版本漂移均零 prompt。 |
| 同一 Session 与一次投递 | 并发同房间第二条保留未执行，不走 OAR queue；另房间可并行。断 WS/换 epoch、重投、GO 前后重启、终稿丢响应均检查独立调用计数。验证原会话活时复用与停止后旧 nativeRef 恢复；拒绝无证明恢复、无 resume 隐式清空和尝试改地址重跑。 |
| 公共事件和内部回答 | 重复 seq、错误 attempt、错 turn、关闭后回调均无投影；无流式时正常交终稿。Codex 原始 request ID 只在原 Session 写出一次，覆盖双作答、非原发起人、逾期、撤回、写回不明、权限审批；OpenCode 默认无同轮题卡，echo 无工具、无题卡。工具模式用实际注入、等待和回写消费证据启用。用线上帧白名单断言零新增流式、题卡、回答或取消帧。 |
| 停止与故障 | 注入 cancel 受理但仍执行、原生流中断、单元主进程已退出但后代存活、缺 nativeRef、旧 ID 重用、晚到终稿。无充分证据报非终态 UNKNOWN 并保持槽，禁止重置或改适配器重跑；原回合与后代已证实停止才清槽，已有终稿只幂等回传。 |
| 历史和媒体降级 | 历史从本机白名单分页，查询不打开 Session，echo 重启后保留已落历史。图片只进通过探测与握手的组合，插入坏附件或对 echo 发图片均零 prompt。检查脱敏、实例隔离与账本身份不经过适配器。 |

## 首次对外开放验收

冻结 03 独立 mock 和双适配器夹具 可先行，群用例在隔离环境运行。结果附件草案 mock 先验证下表行为，签认后再补正式 wire、双 Pod、持久对象存储和 Windows、Android、H5 的执行证据。首次对外只开私聊，最小扩约签认、Server/插件/HuLa 实现及跨端验收全部通过后方可开放。群聊另须主人预设群准入实现并验收，其他体验以各自扩约为准。

| mock / 跨端用例 | 必须观测 |
| --- | --- |
| 用 `resultVectors` 验证冻结 INLINE，用 `markdownResultExtension.vectors` 验证草案；覆盖多字节、CRLF/LF、恰好 262144 字节、超 1 字节及大于上传配置上限。 | 字节边界正确。超 1 字节产出一个完整 `.md`，对从 outbox 到存储及三端下载的实际字节逐字节比较，并复算长度/内容 SHA-256；CRLF/LF 规范化结果等同。超配额显式失败且无成功消息。 |
| 插件上传用错 Bearer、错实例、错 run、错投递、旧 epoch 或人类凭证，提交未封存对象或别的 run 的引用。 | 拒绝越权及不完整结果，零新消息、零 seq 变化，响应不泄露对象存在性或进度。 |
| 部分写入、响应丢失、进程强杀、切 Pod；重发同范围、异字节同范围、错偏移、错误长度和 SHA-256。 | 按持久偏移恢复，重复一致写入和封存返回原进度/引用；损坏或截断对象不得封存。终稿、run 和引用可对账，Session/prompt 计数无新增。 |
| 在封存前后、引用落盘前后、终态提交前后分别断线或重启；两 Pod 并发处理 refresh 和主动回传，重试同摘要及注入异摘要。 | 并发收敛为一条附件回复、一次 seq 增量和同一指针，异摘要隔离。HuLa 按消息 ID 合并实时/历史/refresh；打开与保存均得到完整字节，断流或坏 hash 不算成功，可重试。 |
| 在上传、封存、发布、下载前逐点撤权；并发撤权和提交，换 epoch 或重新授权后重放；检查其他账号访问与缓存。 | 撤权先发生时零新回复，原绑定不可跨代复用；提交先发生时终态与指针保留，失权后无内容访问和缓存复用；已准入流按签认边界验收，孤立对象可回收。 |
| 生产门禁模拟，分别启停私聊与群聊；验证旧群关系和重放触发。 | 首发合法私聊可完成 INLINE 与附件回复；群入口、加入、触发均受门禁控制。仅在主人预设准入验证通过后允许合规群访问。 |

## 静态校验与执行证据

样例按 case 作为独立向量使用，包含正例与反例，反例所带的坏字段只用于定点注入。静态门槛检查有效 JSON、帧类型与方向、请求/响应关联、版本及 ID 类型、结果摘要和 UTF-8 长度、HEAD/Range 响应头、文档相互引用和历史文件摘要。静态校验无法证明真实进程调用、HTTP/WS 往返、耐崩溃、并发终态或 UI；[交接](aiclaw-server-v2-handoff.md)登记本次通过项和真机待验证项。
