# AIClaw 好友、群与主动消息离线验收

对应 [#561](https://github.com/huaaichat/aichatoverview/issues/561)。基线为 #151 合并点 `a4ab451b02f7e3905c75eb66e0858c6f462fa718`，代码和进程测试固定在 `1be27ddf726d9b84b70ea90f732d9780be23bfd7`。另见[协议](aiclaw-mock-social-v1.md)、[正反例](../tests/fixtures/aiclaw-mock-social-v1-examples.json)、[可执行示例](../packages/aiclaw-host/examples/social.mjs)和[进程断言](../packages/aiclaw-host/test/social.test.mjs)。

## 怎样复跑

Linux 7.0.0-38-generic x86_64，Node 24.14.0，锁定 pnpm 11.9.0，Python 3.12.3，util-linux script，使用已有 pnpm 缓存。命令从仓库根目录开始。快速复验可以在 build 后只跑 `node --test packages/aiclaw-host/test/social.test.mjs` 和 `node packages/aiclaw-host/examples/social.mjs`。

```bash
git diff --check a4ab451b02f7e3905c75eb66e0858c6f462fa718 HEAD
root=$(mktemp -d)
git archive 1be27ddf726d9b84b70ea90f732d9780be23bfd7 | tar xf - -C "$root"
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
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
for name in social images groups channels
do
  node packages/aiclaw-host/examples/$name.mjs
done
```

每条路径独立创建临时 HOME、两个合成实例、真实 CLI serve、受管执行器和另一个进程中的回环 HTTP/WS mock。Host 与 mock 之间使用 127.0.0.1 随机端口。mock 使用 SQLite 和私有图片目录。内置包装器走锁定的 OAR 0.147.0、可控 Runtime、kernel、promptAndWait 和原生 answerQuestion。直连夹具及其脚本只依赖 Node 内置模块。测试结束后清除临时目录。

## 逐跳证据

alice 的私聊使 first 获得根运行。随后两个 AIClaw 在 team/main 交替显式定向。每格是本跳新增的可见消息数 / 获得 run 许可的目标数。计数取自 mock 持久消息、投递的 runId 和原消息链接，另核对真实执行器 prompt、接收方真人时间线与消息 ID。根运行不计入跳数。

| 路径 | 内容 | 第 1 跳 | 第 2 跳 | 第 3 跳 | 第 4 跳 | 第 5 跳 | HTTP 发送尝试 | 发送 / 唤醒 |
| --- | --- | --- | --- | --- | --- | --- | ---: | --- |
| OAR 0.147.0 | 文字 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 0 | 11 | 5 / 4 |
| OAR 0.147.0 | PNG | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 0 | 11 | 5 / 4 |
| 直连 | 文字 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 0 | 11 | 5 / 4 |
| 直连 | PNG | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 0 | 11 | 5 / 4 |

- 每行五次发送、五次同键重复调用、一次成功提交后丢响应重试。重复回执与首次消息 ID 相同。前四个目标运行均以 NO_REPLY 结束，第五条可见并标记 not_started，无目标投递。每条路径两轮合计 10 个许可、10 个 prompt、10 条主动消息、0 条终稿回复，四次接收端图片字节与原 PNG 一致。
- 杀掉 serve 并重启两端后，十条记录的来源、内容、权限快照与 ID 未变。第五跳图片仍可在接收端由授权真人下载，零新增许可与 prompt。另测运行中断开 WS，原连接代次失效，重连后同一 prompt 的文字和图片各投递一次。
- 直连另测活运行强杀。重启两端后原槽为 recovering，原 run 的社交调用和重复 start 许可均为 404。没有重新执行或发送。

## 两条路径的拒绝与恢复

- 适配器找出 bob，发给 carol 的请求同键重试返回同一 invitation，换收件人报 REQUEST_CONFLICT。bob 不能代 carol 拒绝，carol 本人拒绝成功。AIClaw 只列出发给自己的申请，接受 bob 后新增双方私聊，alice 读取该房间为 404。可以看到已选中的 plan，看不到另一实例的 secret 或未准入群。只读到有权频道的消息。
- 同频道普通文字和图片均收到 REPLY_IN_CURRENT_RUN。跨频道发送文字和 PNG 后重复请求只得到原 ID，同键更换文本或 JPEG 则冲突。八种自报来源、身份、代次、跳数或语音字段及错误图片 attempt 均为 INVALID_ARGUMENT。修改房间、频道、定向目标或 grant 的八次读写均为 FORBIDDEN。
- 用错实例凭据、运行、原消息、代次、连接、投递摘要、协议或已终结运行访问得到 404。直接给 mock 多传身份、来源或 hop 得到 400。适配器进程只观察到 HOME、LANG、PATH。未协商的直连任务没有社交回调，社交请求计数为零。
- 跨实例或错误附件取图为 404。真人退群重入或屏蔽后再解除，旧图仍为 404。屏蔽期间查找和好友请求也不可用。AIClaw 被移出后重新邀请、或目标频道重置，旧 grant 的读取、文字和图片均失败。原私聊被反向屏蔽再恢复，原任务被撤销并有停止回执。
- 两轮无人类发起人的定向协作各收到一次 declined / HUMAN_ACTOR_REQUIRED，随后可查询好友申请。第一轮 NO_REPLY。第二轮再问触发一次取消，确认停止后 FAILED / HUMAN_ACTOR_REQUIRED。两轮零题卡、零回复，主人、原真人和发送实例均无法读题。

## 失败与复跑

开发时首轮 build 出现 TS2339，请求对象只收窄到 action 字段。改为先限定允许字段再逐动作校验，构建通过。首次示例等待 first 超时，原因是登录协商也误要求 Bearer。改为只在已认证请求要求 Bearer 后，四条示例链均通过。两条路径分组验证完成后，增加了目标重置和来源撤权测试。

第一次干净导出 `037c390` 的 build、lint、入口与九套协议通过。Host 串行通过 12 项后主动停止，补充了原登录绑定、旧许可拒绝、真人退群重入、可见未执行标记及消息顺序。新增定向测试通过后，从上述代码提交重新导出，完整重跑。前一轮中断的结果未计入下表。

| 干净重跑项目 | 结果 |
| --- | --- |
| 冻结离线安装、build、lint | 下载 0 个包，五包构建和类型检查通过 |
| 入口和示例 | 三个编译入口、七个示例语法通过。social、images、groups、channels 分别执行成功 |
| 契约 | 原八套及新增 social v1 均通过。新校验器逐项检查 8 对命令和结果、15 个非法请求、3 个非法结果、图片 attempt 和传输形态 |
| Host | 675.04 秒，原 152 项及新增 14 项全部通过，0 跳过 |
| OpenClaw | 4 个文件，33/33 通过 |
| 旧 Node | 首轮 142.11 秒，1272 通过、13 跳过、1 失败。同目录整套复跑 143.35 秒，1273 通过、13 跳过、0 失败 |
| Git | 基线至交付头 diff --check 通过。旧 Node、OpenClaw 和 pnpm-lock.yaml 未改 |

旧 Node 失败为 `keeps conflict input proof unknown, without a grant, resend or implicit interrupt`。在 `packages/node/src/agent/codex/native-driver.test.ts:343`（旧 V1 仓，见 Git 历史 `a4b6784e`），预期目录中有 0 个 .env，实际看到 1 个。见 [#559 的基线复现](aiclaw-host-groups-acceptance.md#失败与复跑)和 [#560 的同项记录](aiclaw-host-images-acceptance.md#回归与复跑记录)。本次单文件复跑 42/42。另将 #151 原合并点导出到新目录，做相同的冻结离线安装后执行单文件，同样 42/42。两端 packages/node 的树均为 `4115071627bedc6cbe8f69c96f84785252ad0d55`。该竞态仍有调度不确定性，本票未修复。

> 历史注记：旧 V1 包（`@aichat/node`、`aichat-claw`）与 `0.3.5` 契约校验器已于 `#584` 清理；以下两条仅记录当时复跑命令，如需执行请切回 Git 历史 `a4b6784e`。

```bash
pnpm --filter @aichat/node test:run --no-file-parallelism src/agent/codex/native-driver.test.ts
pnpm --filter @aichat/node test:run --no-file-parallelism
```

另在同一干净导出上做直连补充实验，未计入 166 项。使用示例的 pause 运行和进程测试中的插件请求头，并发提交两次同键同内容的 PNG PUT，得到相同回执和一条消息。用合成 Server 对 second 设置 blockUser，屏蔽 first 后再解除。旧定向目标的文字和图片两次均为 FORBIDDEN。设置 mock.faults.socialProtocol 为 aiclaw.mock.social.v0 后轮换 first 的合成身份，登录增加一次、WS 认证增加零次。

## 验证范围

仅覆盖 Linux 单机、单写者、合成用户与受信本机包。主动发图用小型 PNG 和 JPEG，沿用图片 v1 的单件限制和读取校验。50 MiB 的旧回归覆盖原输入链路，主动发图 IPC 仍有整件内存开销。社交接口没有多副本事务、发布与唤醒之间的必达保证或生产分页。多人群跨实例唤醒仅覆盖共享主频道。未验证生产 Server、HuLa、真实社交发送、真实 Agent、模型、真实凭据、跨端 UI、恶意同 UID 安装包隔离、Windows、多副本、断电、部署或发布。
