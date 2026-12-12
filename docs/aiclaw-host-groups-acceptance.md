# AIClaw 群准入与撤权离线验收

[#559](https://github.com/huaaichat/aichatoverview/issues/559) 以 #149 合并点 `a56e4b9c064f517e9d784b7e3cb73f27dbf0d6f8` 为基线。代码提交 `3073c6ff7c38ad16bcb5002200f88abff9266027`。附[群准入 v1](aiclaw-mock-groups-v1.md)、[样例](aiclaw-mock-groups-v1-examples.json)和[进程测试](../packages/aiclaw-host/test/groups.test.mjs)。

## 干净离线复跑

Linux x86_64、Node 24.14.0、pnpm 11.9.0、Python 3.12.3、util-linux 的 script，已缓存锁定依赖。从检出根目录导出待验提交。Host 测试逐文件串行，旧包在其后分别运行。

```bash
git rev-parse HEAD
git diff --check a56e4b9c064f517e9d784b7e3cb73f27dbf0d6f8 HEAD
root=$(mktemp -d)
git archive HEAD | tar -xf - -C "$root"
cd "$root"
node -v
pnpm -v
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
pnpm lint
for f in packages/node/dist/cli.js packages/claw/dist/index.js packages/aiclaw-host/dist/cli.js packages/aiclaw-host/examples/*.mjs
do
  node --check "$f"
done
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
for f in docs/validate-aiclaw-mock-*.mjs
do
  node "$f"
done
node packages/aiclaw-host/examples/groups.mjs
node packages/aiclaw-host/examples/channels.mjs
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
pnpm --filter @aichat/node test:run
pnpm --filter aichat-claw test:run
```

单独复验新增项用 `node --test packages/aiclaw-host/test/groups.test.mjs`。[示例](../packages/aiclaw-host/examples/groups.mjs)在临时 HOME 运行真实 CLI serve 和执行器子进程。独立 HTTP/WS mock 在测试客户端进程监听 127.0.0.1 随机端口，合成身份和 SQLite 数据随夹具清理。默认邀请返回 403。Server 开启、主人预设、群管理员邀请后，主会话 OAR 收到一条完整回复。Bob 在子频道向直连实例提问，Alice 看到 BUSY。Bob 退群触发系统取消，旧答案返回 404。主会话可读 DONE 及终稿，关闭后子频道读返回 404。

## 进程计数

每行是独立场景。grant 来自 mock 持久运行绑定，GO 统计 Host 账本执行 key，prompt、写答、消费和取消取适配器进程 JSONL。回复以 Server 实际生成的唯一聊天回复计数。

| 路径 | 场景 | grant | GO | prompt | 写答 | 消费 | 取消 | 回复 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| OAR 0.147.0 可控 Runtime | 同频道共享 | 2 | 2 | 2 | 1 | 1 | 0 | 2 |
| 零 OAR 直连 SPI | 同频道共享 | 2 | 2 | 2 | 1 | 1 | 0 | 2 |
| OAR | 九次失权后发新消息 | 10 | 10 | 10 | 0 | 0 | 9 | 1 |
| 直连 | 九次失权后发新消息 | 10 | 10 | 10 | 0 | 0 | 9 | 1 |
| OAR | 离线撤权、未证停和另一频道 | 2 | 2 | 2 | 0 | 0 | 1 | 1 |
| 直连 | 离线撤权、未证停和另一频道 | 2 | 2 | 2 | 0 | 0 | 1 | 1 |
| OAR | GO 前、发布前和 prompt 前竞态 | 3 | 2 | 1 | 0 | 0 | 0 | 0 |
| 直连 | GO 前、发布前和 prompt 前竞态 | 3 | 2 | 1 | 0 | 0 | 0 | 0 |

- 默认关闭时，既有关系、邀请、创建和加入子频道、点名及旧管理消息入口均不能启动群任务。打开后仍拒绝另一实例、非管理员邀请、冒填身份、缺点名和错误目标。拒绝组共 0 grant、0 GO、0 prompt。合法私聊、主会话重复点名与新邀请群合计 3 条回复。重发相同请求只回原回执。
- 伪造时将真实频道请求的外层和内部房间一起改写，并将原帧发给另一实例。观察到 1 次 ACK、0 grant、0 GO、0 prompt。分派前、丢 ACK、丢 receipt 三次关门再开启，只有最后一项撤权前已有 1 次绑定，共 0 GO 和 0 prompt。旧帧重放不增加 ACK。
- 同频道不同成员共享原 sessionRef。发起人可见工具预览和题卡，其他成员只见共享状态与终稿。262153 字节 Markdown 经双方下载并验长验哈希。主会话读者、被移除者及重新加入者访问旧附件均为 404，其他有权成员仍能下载。
- 在收到答案后、向 Host 分派之前，分别撤销预设、关闭群聊、正反向屏蔽、移除真人席位、移除 AIClaw 席位、移除 AIClaw 群成员、踢出真人和本人退群。逐项重新开放或重新加入，旧题卡全部拒绝。每次均观察到 Host 关闭原卡、适配器取消和 Server 收到已停回执。仅新的合法消息发布成功。
- 主机掉线后暂挂重连 profile，退群再加入。重连先关闭旧题卡并请求原生取消。仅返回 requested 时仍拒绝重置。强杀 Host、重开 mock 和 Host 后仍 recovering，原频道保持忙，其他频道可执行。
- 在 GO 许可之前撤权时无执行 key。在终稿提交前撤权时 POST 返回 404，无回复。在 open 之后、start 之前撤权时已提交 GO，零新增 prompt，保持恢复中。两条路径均按同一界限计数。
- #149 回归一将允许范围收窄，旧频道拒绝消息，配置和引用不变，空闲重置后可按新策略运行。回归二用故障直连包连续两次 create 返回同一 nativeRef，2 grant、2 GO、1 prompt、1 回复，第二代在 start 前被拦截。

## 失败与复跑

开发期首次运行当时已有的 9 个群用例，6 项通过、3 项失败。跨群注入先用了同一操作 ID 模拟错误目标，命中旧回执后等待 notFound 超时。改为篡改真实在途请求。两条路径撤权后紧接着发送新消息遇到 RUN_BUSY，原因是失权后仍在等预览确认。撤权任务跳过该等待。扩充至 14 项后单文件复跑全过，随后补充已证停回执和读者字段检查。

上述代码提交导出后，冻结安装下载数为零。五包 build 和 lint、三个编译入口、五个示例语法检查、两个可执行示例、原六套和新增协议校验均通过。新校验器覆盖 25 条群命令、7 组点名、7 组撤权和 7 组许可样例。串行全套中 #558 的 9 项与这里新增的 14 项均通过。

干净运行 Host 133/133（原 119 项和新增 14 项），耗时 470.32 秒，无跳过。OpenClaw 33/33。旧 Node 首次和整套复跑均为 1272 项通过、13 项跳过、1 项失败。失败用例 `keeps conflict input proof unknown, without a grant, resend or implicit interrupt` 在 [native-driver.test.ts 第 343 行](../packages/node/src/agent/codex/native-driver.test.ts#L343) 期望目录中有 0 个 .env 文件，实际看到 1 个。单独跑该文件也是 41 项通过、1 项失败。另用同工具链从 #149 合并点全新导出、冻结离线安装和构建，单文件同样在该断言失败（41/42）。本票未改动旧 Node、OpenClaw 或锁文件。关闭 Vitest 文件并行后整套通过，1273 项通过、13 项跳过，耗时 144.54 秒。其中该单文件 42/42 通过。该结果不排除原用例在其他调度下再次失败。

在本票已构建的检出目录运行以下两条追加命令。对照验证将上文 git archive 的 HEAD 换为 `a56e4b9c064f517e9d784b7e3cb73f27dbf0d6f8` 并重复安装、构建和第一条命令。

```bash
pnpm --filter @aichat/node test:run src/agent/codex/native-driver.test.ts
pnpm --filter @aichat/node test:run --no-file-parallelism
```

## 范围

单机、单写者、新数据根、合成身份、短时回环。仅验证已固定 OAR 包的受控 Runtime 和不导入 OAR 的测试直连包。未接真实 Agent、模型、凭据、Server 或 HuLa。未验证历史账本迁移、多副本、断电、Windows、部署和发布。原有极窄的旧代预览清理窗口保持原实现。生产群门禁和跨端联调留给 [#565](https://github.com/huaaichat/aichatoverview/issues/565)。
