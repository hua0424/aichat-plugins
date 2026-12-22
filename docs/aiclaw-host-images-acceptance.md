# AIClaw 图片收发与大附件落盘验收

[#560](https://github.com/huaaichat/aichatoverview/issues/560) 基于 #150 合并点 `dace369f860395387fd7d16113563d9f143da51e`。验收代码 `f2e2351e6c135b31724d369ef6f9c37b64530b6c`。参见[图片 v1](aiclaw-mock-images-v1.md)、[正反例](../tests/fixtures/aiclaw-mock-images-v1-examples.json)、[双路径示例](../packages/aiclaw-host/examples/images.mjs)和[进程测试](../packages/aiclaw-host/test/images.test.mjs)。

## 干净离线复跑

Linux x86_64，Node 24.14.0，pnpm 11.9.0，Python 3.12.3，util-linux script，已有锁文件对应缓存。以下命令从仓库根目录开始。前三个示例分别验证图片、群准入和频道。旧 Node 套件按 #559 记录的 conflict 竞态复跑方式直接关闭 Vitest 文件并行。

```bash
git rev-parse HEAD
git diff --check dace369f860395387fd7d16113563d9f143da51e HEAD
root=$(mktemp -d)
git archive HEAD | tar -xf - -C "$root"
cd "$root"
node -v
pnpm -v
python3 --version
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
pnpm lint
for f in packages/host-adapter-sdk/dist/*.js packages/host-echo/dist/*.js packages/aiclaw-host/dist/cli.js packages/aiclaw-host/examples/*.mjs
do
  node --check "$f"
done
python3 scripts/validate-aiclaw-mock-markdown-result.py
for f in scripts/validate-aiclaw-mock-*.mjs
do
  node "$f"
done
node packages/aiclaw-host/examples/images.mjs
node packages/aiclaw-host/examples/groups.mjs
node packages/aiclaw-host/examples/channels.mjs
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
```

快速复验只跑 `node --test packages/aiclaw-host/test/images.test.mjs`。图片示例启动临时 HOME、独立 HTTP/WS mock、真实 CLI serve 和受管执行器。真人使用合成身份通过 127.0.0.1 随机端口上传图片并发消息，读取一张 69 字节 PNG。空闲重置后切换适配器，第二张图片使用新回复 ID，两个 GET 均为 200。测试与示例退出时清理目录。

## 两条路径的进程证据

每行独立环境。许可取自 mock 持久 run，GO 统计 Host 账本中带执行 key 的投递，prompt 取执行器 JSONL，PUT 统计插件上传尝试，POST 统计终态提交尝试，回复按实际聊天消息计。真人输入上传和 WS 刷新不计入 PUT / POST。

| 路径 | 场景 | 许可 | GO | prompt | PUT | POST | 可见回复 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| OAR 0.147.0 可控 Runtime | 50 MiB 慢网及断流续传 | 1 | 1 | 1 | 0 | 1 | 1 |
| 零 OAR 直连 SPI | 50 MiB 慢网及断流续传 | 1 | 1 | 1 | 0 | 1 | 1 |
| OAR | 群图文、出站中断、丢两次响应 | 1 | 1 | 1 | 3 | 2 | 1 |
| 直连 | 群图文、出站中断、丢两次响应 | 1 | 1 | 1 | 3 | 2 | 1 |
| OAR | 第二张图片失败的六轮 | 6 | 0 | 0 | 0 | 6 | 0 |
| 直连 | 第二张图片失败的六轮 | 6 | 0 | 0 | 0 | 6 | 0 |
| OAR / 直连各自 | open 握手缺少图片能力 | 1 | 1 | 0 | 0 | 1 | 0 |
| OAR / 直连各自 | 非法输出四轮 | 4 | 4 | 4 | 0 | 4 | 0 |
| echo | 探针不支持图片 | 1 | 0 | 0 | 0 | 1 | 0 |

## 真实传输及峰值

[合成夹具](../packages/aiclaw-host/test/image-script.mjs)逐块生成 1×1 PNG，使用带 CRC 的私有辅助块填充到指定长度。实际发送 52428801 字节到真人 PUT 入口得到 413，未登记也未触发任务。随后发送 52428800 字节，mock 在落盘后每个 64 KiB 块延迟 2 ms 回传，首次 GET 仅发 2 字节即断流。第二次请求 `Range: bytes=2-`。Host 下载中可观察到非空且未完成的 .part 文件，此时 prompt 为零。完成后两条路径在执行器中增量读到相同长度和 SHA-256 `996a0f3fb4edffd26c6a823ed376498939d48ec4749b53bbe3b9473cdc53a570`。

测试按每条路径独立启动 serve。读 Linux `/proc/<serve PID>/status` 的 VmHWM，单位 KiB，记录真人上传后且发送消息前、终态确认后的进程历史峰值。该数包含 V8、HTTP 和原生内存，不含 mock、执行器或文件系统缓存。两次读数之差仅供观察，不等同于对象分配量。测试未对不同机器设置固定 RSS 阈值。

| 路径 | 发送前 KiB | 确认后 KiB | 峰值变化 KiB |
| --- | ---: | ---: | ---: |
| OAR 0.147.0 | 89576 | 105056 | 15480 |
| 零 OAR 直连 | 89092 | 107872 | 18780 |

## 拒绝、清理和恢复

- 每次只交付校验后的普通文件，执行器核对 0700 目录、0400 文件、实例目录位置、原顺序、类型和摘要。完成和失败后均断言无输入目录、无上传临时文件、所选工作目录为空。下载中 SIGKILL，重开同根 Host 后清除残片，未执行轮只报失败。
- 第二件损坏、Content-Type 和长度不符、状态未就绪、连续三次断流、准备后到期均整轮拒绝。另测 PNG CRC 损坏、JPEG 输入及输出。框架探测和实际 Session 两级能力失配都显示明确提示。普通语音及带转写、带点名的语音不产生频道投递。错版图片能力在 WS 认证前停机。
- 其他实例、错 run、错消息摘要、错连接、错附件、错协议的读取均为 404。HEAD 忽略 Range，后缀单段 206，越界 416，多段回完整件。屏蔽后立即解除仍不能继续旧任务。群成员被移出后重入，旧、新读者均不能下载旧图。保留原授权的另一成员可读，到期整点 410。失权优先于到期。上传登记前退群整件拒绝，零占额、零回复。
- 群内一条消息带 PNG、JPEG 及文本。首次图片 PUT 中断、第二次登记后丢响应、首次结果 POST 丢响应。重投、同命令重放和 WS 刷新仍只有一次 prompt、一个对象、一个回复指针和一条 seq。发布后 SIGKILL 并重启两端，只重投一次 POST。原回复 ID 不变。
- 适配器返回路径、错误 attempt、音频 MIME、非法字节均零上传。重启前替换本机 outbox 文件为指向相同内容的符号链接，重开后拒绝，零新增上传。输入引用、其他 run 引用和跨 Markdown 协议引用都不能发布为当前图。暂存整一小时未发布时 POST 返回 410。

## 回归与复跑记录

初版构建在区分两类终稿、请求头及联合消息体时遇到 TS2322 和 TS2339。显式区分分支后构建通过，旧附件、profile 和 Markdown 的 7 项定向测试通过。开发阶段分组跑完图片用例。首轮干净回归基于 `707ea7d`，22 项通过后主动中止，补齐独立 mock 命令行的语音拒绝和 OAR 原生图片帧的协商开关。随后从本页代码提交重新导出并完整复跑。

干净安装下载 0 个包。五包 build、lint、三个编译入口、六个示例语法、三个可执行示例、原七套及新增协议校验通过。新校验器覆盖 8 个消息向量、10 个元数据向量、6 个输出和两个摘要。Host 串行 570.37 秒，原 133 项加新增 19 项，共 152/152，无跳过。OpenClaw 33/33。基线到交付头 git diff --check 通过。

旧 Node 首次串行运行 150.25 秒，1272 通过、13 跳过、1 失败。单独运行下列命令得到 41/42，同一项失败。`packages/node/src/agent/codex/native-driver.test.ts:343`（旧 V1 仓，见 Git 历史 `a4b6784e`）的 `keeps conflict input proof unknown, without a grant, resend or implicit interrupt` 在目录中看到 1 个 .env 文件，期望 0 个。[#559 的同一竞态记录](aiclaw-host-groups-acceptance.md#失败与复跑)已有基线复现。本次对比 #150 和验收提交，packages/node 的 Git 树 ID 均为 `4115071627bedc6cbe8f69c96f84785252ad0d55`。旧包和锁文件均无改动。

> 历史注记：旧 V1 包（`@aichat/node`、`aichat-claw`）与 `0.3.5` 契约校验器已于 `#584` 清理；以下两条仅记录当时复跑命令，如需执行请切回 Git 历史 `a4b6784e`。

```bash
pnpm --filter @aichat/node test:run --no-file-parallelism src/agent/codex/native-driver.test.ts
pnpm --filter @aichat/node test:run --no-file-parallelism
```

在同一干净目录复跑整套，160.43 秒，1273 项通过、13 项跳过、0 失败，包括该文件 42/42。另将 #150 导出到新目录、冻结离线安装后直接执行上述单文件命令，42/42 通过。结果仍有调度相关的不确定性，本次未修复该竞态。

## 范围

仅验证单机单写者、合成身份和可信受管包。图片协议自定输入 1 至 4 张和独立单图终稿。大件测量覆盖真人上传与 Host 输入，输出图片由适配器返回受限字节，IPC 仍有整件内存成本。容器结构检查不保证像素可解码。同 UID 恶意包隔离、超大输出图片峰值、真实 Agent、模型、凭据、后端、HuLa、跨端联调、Windows、多副本、断电、部署和发布均未验证。
