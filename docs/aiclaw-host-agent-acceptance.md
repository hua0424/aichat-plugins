# Linux Agent 无密钥接入验证

[任务 #567](https://github.com/huaaichat/aichatoverview/issues/567) · [安装回归](aiclaw-host-platform-acceptance.md) · [预览](aiclaw-host-preview-acceptance.md) · [问答](aiclaw-host-questions-acceptance.md) · [恢复](aiclaw-host-recovery-acceptance.md)

基线为 #155 合并提交 `40d1577cc3dc76f92223271deec2438c16be364e`。本次只验证非 root Linux。锁定 npm 包 `@botiverse/oar@0.147.0`，只调用公开 API。所有身份、输入、凭据和原生响应均由测试生成。独立回环 mock 在测试进程运行，Host CLI、受管执行器和协议替身分别是子进程。没有接入账号、模型、真实后端或系统登录态。

## 证据分层

| 路径 | 安装来源及版本 | 确认到的行为 | 限制 |
| --- | --- | --- | --- |
| 进程内 OAR Runtime | 仓内 question-runtime、streaming-runtime 等夹具 | Host 问答、撤回、超时、跨消息提示、摘要和工具投影。多选题用中文题干作 OAR 原生键，经题卡选项回写原键 | 仅覆盖受控 Runtime 和 Host SPI |
| 第三方直连 | 本地独立包与外部 SDK kit | echo、问答、恢复、独立装卸及版本锁沿用回归 | 直连不经过 OAR |
| 内置 Codex | 临时 PATH 中的合成 app-server，自报 codex-cli 0.172.0 和降级对照 0.106.0 | Host 真实 discover、configure、start 和 OAR isolated。创建、恢复、预览、同轮问答、取消、失联、重复投递有进程断言 | 只确认 RPC、启动参数和合成响应，不证明权限实际生效或模型遵从人设 |
| 内置 OpenCode | 临时 PATH 中的合成 ACP，自报 1.18.30 | Host 能执行安装探测，完全控制未验证，configure 返回 1，不保存默认项、不启动 ACP。另起独立测试进程直接使用 OAR isolated 验证创建及恢复 | Host 未放行。ACP 测试未经过 Host 投递，不能据此启用 next_message 或 same_run |
| 真实 Codex、OpenCode | 均未安装、未调用，实际版本和来源待验 | 无真机结论 | 实际权限、模型、账号、原生恢复、工具与后代清理、网络和耗时均待验 |

## 合成任务的判据

- [定向测试](../packages/aiclaw-host/test/agent-compatibility.test.mjs)只把[协议替身](../packages/aiclaw-host/test/native-protocol.mjs)写成临时可执行文件。Host 的 HOME、PATH、工作目录在临时目录内。常规 Codex 路径没有注册额外 Runtime。无人类发起人用例另注册受控发送方。安装身份核对真实路径加文件内容的 SHA-256 和 discover 展示指纹，改写同版本文件后旧会话拒绝执行。
- Codex 两次投递依次发生 thread/start 和 thread/resume，沿用同一 thread。核对 cwd、model、更新前后的 baseInstructions、approvalPolicy=never、启动 sandbox_mode 和恢复 sandbox 均为 danger-full-access。意外审批被拒绝，终态为 FULL_ACCESS_REQUIRED。
- OAR 包内 runtimes/codex/rpc-control.js、session.js 和 runtime-requests.js 分别记录请求、回执和原生问答。prompt 没有 spanId。执行器用 attempt 锁定 prompt，再以同 requestId 的 accepted.native.turn.id 绑定轮次。题卡必须同时匹配原生 threadId 和 turnId。子线程、无归属请求、其他轮次、原生工具参数、输出、commentary 和 reasoning 不进入本轮公开正文。observe/turns.js 的 promptAndWait 会汇总根会话多个 span 的增量并接受首个终态，因此 Codex 单独等待匹配的原生终态。缺少可信结束证据时保槽。
- 在 mock 协商开启、安装声明未拒绝且会话提供答题接口时，Codex 使用 userQuestions=host。每轮答题前可读到工具开始、结束和正文三条预览。首次答复 202，重复 409。两轮各一个 prompt、一次原调用写回、一条可见结果，分别得到园林和海岸行程。题卡用局部编号，原生键只在执行器内回映。旧版对照不启用 host 问答，由 OAR 返回空答案，未验证跨消息接续。
- 取消必须收到匹配的 turn/interrupt 和 interrupted 结束，原生进程与执行器均退出。替身中途以 7 退出时，重复投递仍仅一次 prompt，Host 重启后 UNKNOWN_AFTER_RESTART，同会话新消息 RUN_BUSY。另测丢失结果响应后两次提交、一次 prompt、一条回复。合成环境标记及 IPC 双向消息只记录检查结论，测试未证明同一系统用户下的文件系统隔离。
- [OpenCode 单独探针](../packages/aiclaw-host/test/opencode-session.mjs)由定向测试在私有环境启动。使用 session/new、session/list、session/load，核对目录、模型选择、同一会话两次 prompt 及两次 exited。第二进程按合成会话文件接续第一条问句。两次权限 RPC 都在 allow_once 与 allow_always 中选择后者。锁定 OAR 明确拒绝原生 userQuestions，未声明恢复时可即时替换 systemPrompt。权限 RPC 无法证明原生策略、插件和工具都允许完全控制。

## R2 反例与判据

- **无人类发起人**。用受控 social Runtime 发送合成同伴消息，回环 mock 以 AICLAW 身份唤醒另一实例。接收端经过真实 Host、执行器、内置 Codex 和 OAR isolated。原生 RPC 898 至 900 缺归属或归属不符，不得回写。首个有效 RPC 901 恰好收到一次 `{"answers":{}}`。重放 901 后仍为一次 prompt、零中断、一次「路线declined」回复。另例在 901 收到回写后才发 903，只允许一次匹配中断，收到 interrupted、原生进程与执行器退出码均为 0 后确认 FAILED/HUMAN_ACTOR_REQUIRED，零回复。两例均无题卡，主人、成员和发信方读取都返回 404。
- **同栈顺序**。OAR 0.147.0 的 runtime-requests.js 先同步发布 kernel.request，随后才 questions.hold。Codex 自动拒答同步认领原对象，一个微任务后核对原会话、执行键、轮次和待答对象，再消费并调用一次。真人答题不延后。单独替换测试进程内的 Codex Session，依次构造撤题、已答、取消、撤权、结束、关闭、换轮复用 ID。取消时让 abort 保持未决。旧写入和额外中断均须为零。模拟调用返回 unknown_request 或抛错时不重发，活跃时各中断一次，换轮后不得中断新轮。
- **终态归属**。OAR 的 projection.js 优先从顶层 turnId 取 span，还会把未知状态投影为失败。Codex 收到根会话、非子代理、非 elided 且 span 匹配的结束事件后，仍须核对 turn/completed 原帧的 threadId、嵌套 turn.id、终态 status 和可选顶层 turnId。注入两向冲突、无效顶层 ID、缺嵌套 ID 或状态、inProgress、错误或缺失线程，再发正文及省略顶层 ID 的合法 completed，只能得到「路线继续」一次。只有污染帧后进程退出 7 时继续保槽。另验匹配 failed 和 interrupted。

## 复跑

使用 Node 24.14.0、对应 npm 11.9.0、实际 pnpm 11.9.0、Python 3、GNU tar、util-linux script。先在专用测试 HOME 下预置冻结依赖 store 和供应链元数据缓存，PATH 仅包含受信工具和系统目录。固定头取关联 PR 的 40 位 SHA。在仓根运行，缺缓存则停止。不要携带用户配置、代理、账号、认证变量或外部预载。

```bash
set -euo pipefail
test "$(git rev-parse HEAD)" = "$SOURCE_SHA"
# 历史基线对比（#584 已清理旧 V1 包；如需复核当时状态请切回 a4b6784e）
# git diff --exit-code 40d1577cc3dc76f92223271deec2438c16be364e HEAD -- packages/node packages/claw pnpm-lock.yaml
env -i HOME="$TEST_HOME" PATH="$TEST_TOOLS:/usr/bin:/bin" LANG=C.UTF-8 \
  COREPACK_ENABLE_NETWORK=0 pnpm_config_offline=true pnpm_config_manage_package_manager_versions=false \
  bash packages/aiclaw-host/native/linux-suite.sh
```

[Linux 入口](../packages/aiclaw-host/native/linux-suite.sh)从 Git 归档导出，安装时使用 offline.cjs 禁止联网，执行离线冻结安装、五包构建和 lint、语法、SDK、安装消费、十套协议与单线程回归。可在导出目录构建完成后单跑 `node --test packages/aiclaw-host/test/agent-compatibility.test.mjs`。R2 定向 23 项（12 项进程测试和 11 项受控顺序测试）包含在 Host 206 + 23 项中，旧 Node 单文件也单列。逐轮实测 SHA、计数、退出码和失败对照记录在关联 PR。只共享脱敏结论，原始日志和 kit 留在私有临时目录。

R1 首次开发定向 6 项通过 3 项。缺题卡、其他轮次正文进入终稿均可复现。另一项把旧连接的重复帧发到新连接，因 epoch 不匹配被忽略。改为原连接内验证重复投递，重启后独立查询未知状态。补充审批对照后按最终头重新执行完整一轮。

R1 固定头 `39873a8c3a219f19b95ec89806634e7292fd80dc` 开发整轮 23/23。独立审查整轮 22/23，唯一失败为 native-consume 的 clean-install 超时。同 kit 单跑通过，保留整轮失败。采样负载峰值 28.73，因果未证。R2 沿用原 20 秒限制和原 23 步，不拼接单跑结果。

在 R1 导出中只加入反例，进程定向 5 项通过 1 项、失败 4 项。首问及二问均无原 RPC 回写，冲突帧误报 ADAPTER_FAILED，污染后失联未保槽。匹配 failed 对照通过。受控顺序初版 9 项通过 1 项、失败 8 项，复现了旧写入及迟到异常中断新轮。两组退出码都是 1。R2 开发首编遗漏一处 span 引用，TypeScript 返回 2，已修正。单独的 OAR 顺序探针初次误用非 UUID 的 inputId，在 prompt 前退出 1。改用 UUID 后，两个独立 isolated Session 分别同步、延后一个微任务调用 answerQuestion 各一次，前者 rejected/unknown_request，后者 answered，探针退出 0。完整固定头各步的时间、负载和退出码见 [PR #157](https://github.com/hua0424/aichat-plugins/pull/157)。

## 最小真机补测计划

另行授权后优先使用独立 Linux 测试用户和空 HOME，固定一个受信来源的 OpenCode 版本并记录文件散列。先在隔离 OAR 中限定一次无副作用的目录内读写任务、一个测试模型和两条消息，核实实际权限、原生持久化、模型、目录与人设更新。尝试原生或经验证的工具问答，记录能否暂停和写回。若只能跨消息，验证第二轮引用第一轮随机标记，并记录两次 run、同一代、零卡及明确提示。另测取消和失联后的进程退出。取得完全控制等准入证据后再单独评估 Host 放行及同样的端到端复验。Codex 也须用获准的真实安装、测试账号和模型独立复测，尤其是请求时序、权限与中断。Windows、macOS 和真实 Server 均在本次范围外。
