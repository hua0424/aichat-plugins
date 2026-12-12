# AIClaw 运行恢复、取消取证与投递边界

[伞仓 #562](https://github.com/huaaichat/aichatoverview/issues/562) · [插件 PR #153](https://github.com/hua0424/aichat-plugins/pull/153) · [取消协议](aiclaw-mock-run-cancel-v1.md) · [运行示例](../packages/aiclaw-host/examples/run-cancel.mjs) · [进程测试](../packages/aiclaw-host/test/recovery.test.mjs)

## 如何复验

基线是 #152 合并点 `1a6a20541edab765dac0d5fd5686c83db439d8c2`。R2 使用 PR 正文指定的完整 SHA。执行前检出该提交并确认 `git rev-parse HEAD` 一致。Linux 7.0.0-38-generic，Node 24.14.0，pnpm 11.9.0，Python 3.12.3，util-linux script。使用已缓存依赖。以下每轮从插件仓根目录开始，另建临时目录。运行结束后只删除这次导出的目录。

```bash
base=1a6a20541edab765dac0d5fd5686c83db439d8c2
git diff --check "$base" HEAD
root=$(mktemp -d)
git archive HEAD | tar xf - -C "$root"
cd "$root"
test "$(id -u)" != 0
uptime
cat /proc/pressure/{cpu,memory,io}
python3 -c 'import os,signal; fd=os.pidfd_open(os.getpid()); signal.pidfd_send_signal(fd,0); os.close(fd)'
script -qec 'test -t 0 && test -t 1' /dev/null
node -v
pnpm -v
python3 --version
export pnpm_config_workspace_concurrency=1
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
pnpm lint
for f in packages/node/dist/cli.js packages/claw/dist/index.js packages/aiclaw-host/dist/cli.js packages/aiclaw-host/examples/*.mjs packages/aiclaw-host/test/*.mjs
do
  node --check "$f"
done
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
for f in docs/validate-aiclaw-mock-*.mjs
do
  node "$f"
done
node --test --test-concurrency=1 packages/aiclaw-host/test/recovery.test.mjs
node packages/aiclaw-host/examples/run-cancel.mjs
node packages/aiclaw-host/examples/social.mjs
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
pnpm --filter @aichat/node test:run --no-file-parallelism
pnpm --filter aichat-claw test:run --no-file-parallelism
uptime
```

每套单独留存完整标准输出、错误输出、版本、命令、退出码、起止时间、负载、内存及 PSI。可设置 `TMPDIR=$(mktemp -d /dev/shm/562.XXXXXX)` 并导出，供合成 HOME 与回环夹具使用。干净源码与依赖仍在磁盘。Host 全套逐条包含 recovery、social 和 images，可从同一轮核对。失败时保留该轮，排查后在相同 SHA 重新跑受影响的完整套件。定向结果单列。

#152 的独立补跑使用另一份导出。检查 native-driver 竞态时可另跑单文件，再执行整套，分别保留日志。

```bash
root=$(mktemp -d)
git archive 1a6a20541edab765dac0d5fd5686c83db439d8c2 | tar xf - -C "$root"
cd "$root"
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
uptime
node --test packages/aiclaw-host/test/social.test.mjs
node packages/aiclaw-host/examples/social.mjs
pnpm --filter @aichat/node test:run --no-file-parallelism
uptime
```

## R2 撤权与启动边界

在两条路径上执行以下定向复现。用例使用[仅载入测试 Host 的屏障](../packages/aiclaw-host/test/execution-barrier.mjs)拦截自建子进程的 GO 或 opened，另由回环 mock 暂停 start 许可响应。执行器不继承预载脚本。

```bash
node --test --test-concurrency=1 --test-name-pattern='mixed groups-only|durable GO|start permit in flight|non-resumable|foreign end|same-tick|accepted twice|rechecks before GO|initiator cancels before' packages/aiclaw-host/test/{groups,recovery}.test.mjs
```

- 私聊启用 groups，关闭 social 和 runCancel，适配器为 next_message。未协商的主动取消、问答读取均拒绝，群组许可请求为零。屏蔽用户后立即恢复并重复撤权，等待原生中断时仍占槽，无 stopped。仅在原 key 的 aborted、证据引用、非空闲执行器正常退出及进程组消失均核对后，才检查 settled 和 stopped。新一轮运行中重发旧撤权，后续投递正常完成。
- GO 已持久化但未发送、许可在途、首次打开但未发 start 分别注入撤权或取消。显式中断使该轮发出一次 skip，零 prompt，零适配器取消。许可成功与错误响应都覆盖。撤权不发结果，普通取消各发一次 CANCELLED。独立许可错误或把已跳过回合的终止事件替换成其他 executionId 仍为 recovering 且保槽。旧绑定保留，下一次 resume 仍是原 nativeRef。首次跳过不写 opened。直连另测无 resume 包，后续首次执行可进入，执行后上下文丢失仍拒绝重开。
- OAR 在 prompt 可见前登记本轮，延后任务核对同一轮。直连、OAR 均在同一拍发起两次中断，再让下一轮先自然完成，核对各轮只有一次结束。另经真实 Host 暂扣 aborted，验证两次 202 期间同一槽未释放，放行后每路径一次 prompt、一次原生取消、一次 aborted、一次 CANCELLED、零回复。原待答慢取消仍需单独的终止证据。
- 本机处置成功的停止请求仅一次，后续在 12 秒内只读查询，允许短暂 live。最终须为 unknown，始终 recovering 且 held。活跃写者、伪造进程时间及强解锁请求均拒绝。

## 边界与故障证据

使用各自独立的临时 HOME、账本和回环 HTTP/WS mock。测试进程托管 mock，实际编译的 Host CLI、探测、执行器及故障后代为独立 Linux 进程。双方通过真实序列化和 socket 通信。mock 账本、Host 落盘和适配器审计分开计数。OAR 路径使用锁定的 0.147.0、可控 Runtime、kernel 和 promptAndWait。直连夹具只导入 Node 内置模块和本地故障脚本。所有用户、房间、授权和消息均为合成数据。

- 配置追赶从收到许可起用单调时钟计五秒。基线最后一轮重读约在 4.4 秒，4.6 秒抬升实例下限后仍只有七次 GET。修复后严格前进的通知打断旧退避或旧轮询，重复和倒退通知不重置时钟。干净导出成功例第八次请求在 4664 ms，失败例在 4614 ms，后者约 5020 ms 落盘 PROFILE_VERSION_UNAVAILABLE。另一次首次 GET 在 128 ms 阻塞，通知后 4655 ms 发出第二次 GET 并取得新版本。观测起点为测试读到 queued，允许轮询偏移。五秒约束配置等待，随后探测、打开和发布另计。[原 Host 用例](../packages/aiclaw-host/test/host.test.mjs)保留丢通知、持续低版本、慢 GET、探测期间换人设和 GO 前复核。过期投递不随新配置恢复。
- 真实伪终端列出两个候选，输入 2 选 B。默认改 A 后移走 B，旧会话明确失败且 A 零接管。原目录恢复 B、重启，B 的两次打开依次为 create、resume，A 只执行新房间一次。原失败记录没有 GO。配置支持行注释、行尾注释和块注释，字符串内的 URL 和斜杠保持原样。只编辑目标地址，替换值区域内的注释随旧值移除，其他内容保留。不支持尾逗号。通过同目录私有临时文件原子替换。
- [原图片用例](../packages/aiclaw-host/test/images.test.mjs)保留路径、普通文件、0400、目录 0700、校验与清理。补充在真实执行器内尝试以 r+ 打开，不写内容。普通 UID 必须收到 EACCES。root 仅验证模式位。这没有提供对同 UID 恶意代码的隔离。
- 混合协商时，支持社交的 mock 为私聊保存了权限快照，撤权经 groups v1 下发。缺少社交回调的 Host 曾按 mentions 过滤，原卡一直等到超时。修复仅认已协商组协议下持久绑定的投递摘要，按原实例和当前 epoch 关闭卡片并请求中断。屏蔽后立即解除也不能复活旧卡。
- [原 INLINE](aiclaw-host-inline-acceptance.md)、[Markdown](aiclaw-host-markdown-acceptance.md)、[问答](aiclaw-host-questions-acceptance.md)、[频道](aiclaw-host-channels-acceptance.md)和[群组](aiclaw-host-groups-acceptance.md)保留旧 epoch 404 换连、当前撤权停投、1120 条 receipt 积压、Markdown 上传与发布冲突、丢响应、强杀、重连、原成员代次和重置围栏。新增一个慢 POST 期间另一房间的终稿先发布。每连接最多两个出站请求，已占用的载荷不能重复认领。原 run 已由竞争请求写入 NO_REPLY 时，先前的 INLINE 获 409。换连和重复查询均不得补交冲突内容。
- GO 前后注入在 Host 子进程中拦截 ledger.json 的原子替换，只在目标投递即将提交 go_committed 时强杀该 Host。替换前重启明确失败，替换后尚未发 IPC 也视为可能已执行。同房后续投递 RUN_BUSY。两次重启各查询三次，均未打开 Session。
- 取消协议只在回环显式协商，未协商仍沿用原题卡行为。拒绝主人、其他真人、错误代次、AI 发起、伪造 stop 和错版请求。收到 202 后仍需核对原回合结束证据和执行单元退出。待答慢取消期间重复取消、查询和重置不会写答案或增加 prompt。模拟终止后再释放槽。自然完成与取消竞态以实际终态为准。

### 双路径定向计数

每行均在直连、OAR 0.147.0 分别独立断言，表中为每条路径的单场景计数。前两列区分 Server 授权和实际 prompt。POST 包含丢响应重投及测试注入的竞争请求。进程测试名称及断言见 recovery.test.mjs。

| 场景 | 许可 | prompt | 原生取消 | 结果 POST | 可见回复 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 运行中与待答各一次取消，再一次 NO_REPLY | 3 | 3 | 2 | 5 | 0 |
| 排队取消和打开后 prompt 前取消 | 2 | 0 | 0 | 2 | 0 |
| 私聊混合协商撤权 | 1 | 1 | 1 | 0 | 0 |
| GO 替换前、后及同房忙拒绝 | 3 | 0 | 0 | 2 | 0 |
| 慢 POST、新任务、异摘要冲突 | 2 | 2 | 0 | 3 | 1 |
| 主执行器已退、后代仍写盘 | 1 | 1 | 0 | 0 | 0 |

## 本机处置

```bash
node packages/aiclaw-host/dist/cli.js reconcile --instance first --run run-1
# 仅在已核对本机合成实例、运行和归属，且对应单写者已经退出时使用
node packages/aiclaw-host/dist/cli.js reconcile --instance first --run run-1 --stop
```

单实例配置可省略 --instance。读操作不连接 Server，不导入适配器，不发送信号。Host 活跃时每 250 ms 从执行器主线程的 Linux children 文件采集最多 64 个同会话同组直接子进程，复核父进程身份后记账。只记录正面归属证据，不能用空列表证明没有进程。测试让执行器退出、受管子进程继续写入，然后重启 Host、重复刷新并核对频道拒绝重置。

显式 --stop 先取得同一 SQLite 写锁，校验 recovering、槽、run、会话代次、attempt、executionId、boot ID、PID、创建时间、会话与进程组。仅向仍可证明身份的成员单独发信号。使用本机 /usr/bin/python3 和 Linux pidfd，在取得句柄后再次核验身份，失败时不会退化成按数字 PID 或进程组强杀。拒绝伪造启动时间、活跃写者和 --force。stop_requested 只代表发出停止请求。再次查询可见 unknown，缺失原生终止证据时继续保槽。没有远程 reconcile 或强制解锁。漏采、脱离原会话的后代、外部 daemon、旧账本缺字段及跨 boot 的归属不推断。探测仍有独立的有界清理。

## R1 本机运行记录（历史）

以下代码与用例为 `61bba3caf263540d00bc3489db2daaef16dd8345`。R2 固定头实测见 PR 正文。

以下使用一分钟负载均值。机器为 16 个逻辑核，观察期间多次超过 500，峰值采样 979.48。多次命令会话中断。重跑结果分轮记录。

- 在 #152 干净导出完成冻结离线安装、build。复制最初两条新测试到临时文件做对照，首轮配置测试在 ready 前超时，第二轮得到七次 GET 而非八次，两轮直连私聊撤权均等不到停止回执。临时文件已移除。
- 开发中最初尝试直接依赖锁内已有的 jsonc-parser。锁文件变动触发 pnpm 供应链校验，离线命令仍尝试访问注册表。停止后撤回依赖和锁变更，保留本地定点编辑。首轮类型检查还发现闭包内 local 可能为空，改用已校验的配置解构值。
- 开发定向首轮通过两条配置测试，其余遇到绑定和读题超时。复跑修正测试中 RUN_BUSY 的错误体字段。接着一轮 4/5，直连后代用例因系统停顿超过 120 秒而自退。将测试子进程兜底延长，目录消失即自退。下一轮该项通过，TTY 未等到提示，直连未到达 GO 故障点，手动结束本轮自建 Host 并为故障点增加有界等待。最后一次指定 TTY、直连 GO、两路径早期取消与慢投递共 6/6，耗时 65.52 秒。各轮均不计为整套。
- 代码头重新导出后冻结安装解析 296 个包，复用 294，下载 0。安装开始负载 323.67，build 开始 217.13，lint 开始 99.00，五个包均通过。三个编译入口和八个示例语法通过。原九套与新增 run-cancel v1 共十套协议通过，新协议含 20 个非法样例。OpenClaw 4 文件 33/33。旧包与锁文件的 Git 差异为空。

- 首轮独立 recovery.test.mjs 从负载 463.99 到 349.88，用时 239.48 秒，15/17。OAR 发起人取消在等待 prompt 时超时，直连积压用例在等待第一条被暂扣的 POST 时超时。期间一分钟负载曾升至 766.33。两套取消示例随后均收到 202 并以 CANCELLED 结束，回复数为零。
- 原导出不改代码，单独复跑上述两项与两条路径的混合图片回归。负载从 309.39 到 278.51，用时 59.91 秒，4/4。图片用例均为 1 次许可、1 次 GO、1 次 prompt、3 次上传、2 次结果提交和 1 条可见回复，执行器对只读输入的 r+ 打开收到 EACCES。两轮结果各自计数。

```bash
node --test --test-concurrency=1 --test-name-pattern='oar only the initiator|direct stalled publication|mixed group input' packages/aiclaw-host/test/{recovery,images}.test.mjs
```

同一干净导出再次完整执行 recovery.test.mjs，负载从 152.17 到 227.37，用时 351.15 秒，14/17。首次失败的两项本轮通过。本轮普通末段通知成功例、OAR 的 GO 替换用例、直连早期取消用例都在等待 Host ready 时超时。两轮均未取得单轮 17/17，未放宽测试时限或五秒配置预算。

### R1 尚未完成的回归

上述定向测试结束后，串行验证脚本在等候窗口内未获得低负载。16 核机器上，本次选择在一分钟负载低于 40 且 memory full avg10 低于 1% 时才启动下一套长回归。2026-12-13 01:48:40（上海）结束等候时负载 384.07，命令会话恢复时 02:01:23 仍为 456.34。未启动 #152 基线单轮 social.test.mjs、social.mjs 示例及旧 Node 全套，也未启动本分支 Host 183 项整套或旧 Node 全套。不能以开发定向结果、前序验收或不同轮次的并集判为通过。

旧 Node 的 [native-driver conflict 既有波动](aiclaw-host-social-acceptance.md#失败与复跑) 本次未验证，不能归为本次新增失败或已消除。低负载时按开头命令完整补跑。若该项失败，保留该轮日志，同目录依次执行以下两条。

```bash
pnpm --filter @aichat/node test:run --no-file-parallelism src/agent/codex/native-driver.test.ts
pnpm --filter @aichat/node test:run --no-file-parallelism
```

## 范围

仅单机 Linux、单写者、受信本机安装和可控 Runtime。未验证真实 Server、HuLa、真人社交、真实模型或 agent、生产凭据、Windows、多副本、断电、容器、部署及发布。未更改旧 Node、OpenClaw 或依赖锁。
