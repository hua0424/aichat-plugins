# AIClaw 私聊与群频道离线验收

[#558](https://github.com/huaaichat/aichatoverview/issues/558) 以 #148 合并点 `ce88a178e29eca7129ba62342b48597eed430da2` 为基线。代码提交 `d72752d3cfd50719eb5d66a7e22fbf9bd0f63bc4`。[频道 v1](aiclaw-mock-channels-v1.md)说明协商、身份、代次与重试。[正反样例](aiclaw-mock-channels-v1-examples.json)由[校验器](validate-aiclaw-mock-channels.mjs)对照 Host 与 mock 执行。

## 复跑

Linux x86_64，Node 24.14.0，pnpm 11.9.0，Python 3.12.3 和 util-linux 的 script。使用已有锁定依赖缓存。干净目录由 git archive 导出，安装下载数为零。先在检出根目录运行以下命令。

```bash
git rev-parse HEAD
git diff --check ce88a178e29eca7129ba62342b48597eed430da2 HEAD
root=$(mktemp -d)
git archive HEAD | tar -xf - -C "$root"
cd "$root"
node -v
pnpm -v
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
node packages/aiclaw-host/examples/channels.mjs
```

[示例](../packages/aiclaw-host/examples/channels.mjs)在临时 HOME 创建隔离目录和合成凭据。独立实现的 HTTP/WS mock 在客户端进程监听 127.0.0.1 随机端口。真实 CLI serve 和执行器使用独立 Linux 子进程。Alice 创建 team/plan 并选择 Bob，Bob 配置直连。dm/main 通过 OAR 提问，team/plan 同时提问，第二个运行显示 SHARED_DIRECTORY。两个请求各得到 202，Bob 后续消息沿用共享会话。重置后 Bob 选择另一个框架与目录。输出原群成员、两代共三条群消息及各自终稿指针。程序退出自动清理临时环境。

```bash
pnpm lint
node --check packages/node/dist/cli.js
node --check packages/claw/dist/index.js
node --check packages/aiclaw-host/dist/cli.js
for f in packages/aiclaw-host/examples/*.mjs; do node --check "$f"; done
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
node docs/validate-aiclaw-mock-run-preview.mjs
node docs/validate-aiclaw-mock-questions.mjs
node docs/validate-aiclaw-mock-management.mjs
node docs/validate-aiclaw-mock-channels.mjs
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
pnpm --filter @aichat/node test:run
pnpm --filter aichat-claw test:run
```

## 进程证据

单跑新增九项使用 `node --test packages/aiclaw-host/test/channels.test.mjs`。见[测试源码](../packages/aiclaw-host/test/channels.test.mjs)。下表统计跨两次配置的长回复与新代问答用例。每次都核对 Host 落盘的 key、适配器侧 JSONL 和 mock 的授权及回复指针。

| 路径 | 许可 | GO | prompt | 写答 | 消费 | 可见回复 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| OAR 0.147.0 可控 Runtime | 2 | 2 | 2 | 2 | 2 | 2 |
| 零 OAR 直连 SPI | 2 | 2 | 2 | 2 | 2 | 2 |

两条路径第一代各上传 262153 字节。首次上传响应和终稿响应分别丢失，观察到 2 次上传和 2 次终稿 POST，下载全文通过长度与 SHA-256 校验。另一频道读者访问预览与下载均为 404。第二代重新 create，nativeRef 变化，旧增量没有增加接收数，旧答案在原 run 和新 run 均为 409。每个历史引用各有自己的单条 run。

| 用例 | 核对结果 |
| --- | --- |
| 私聊并行 | 同一实例、同一真实房间的 main、work、travel 同时持有 3 个不同槽，框架分别为 echo、fixture、same_run。切换目录和模型生效。同目录第二个运行收到提示。运行中和待答重置均为 RUN_BUSY。忙时消息保留未读、未执行，重试零新增许可。空闲 echo 重置后记录 close，重新配置并取得新引用。 |
| 群共享和隔离 | 非准入群关闭，越界选人 403，非频道成员读写 404。两成员同版本选择返回一次 200 和一次 409。强杀 Host、同数据根和端口重开 mock，另一成员以原 nativeRef resume。群主入口和同房间另一实例独立。伪造同实例其他频道的历史记录返回 502。 |
| 竞争和幂等 | 丢 receipt 与阻塞探针时拒绝重置，探针释放前 prompt 为零，释放后仅一次。并发重置只升一代。重置与发消息并发时仅允许一个成功。丢重置响应后双端重启，lookup 原回执只升一代。旧配置和旧消息回执不改新快照，更改同一请求内容返回 409。 |
| 未证停和恢复 | 两条路径分别让取消只返回受理，重置仍为 RUN_BUSY。强杀后保留 recovering，原频道再次重置与发送均被拒。另一个频道正常运行。各路径共 2 次许可、2 次 prompt、1 次取消和 1 条回复。主人代答、代停分别在题卡和管理入口被拒。 |
| 协商与补交 | 错版登录零 WS 认证。旧消息入口被拒，伪造错版和越界配置零授权。另将已证停的旧代终稿 POST 挂起，重置后新代独立落盘，再放行两条终稿，指针各归原消息。 |

## 回归与限制

干净检出的五包构建、lint、三个编译入口和四个示例语法检查、原五套协议及新增协议通过。频道校验含 13 条请求、8 条响应、5 组资源与 5 组版本样例。

本机串行运行 Host 全套耗时 395.38 秒。原 110 项及新增 9 项共 119 项全部通过，无失败或跳过。旧 Node 1273 项通过、13 项跳过，OpenClaw 33 项通过。三套测试首次全量运行退出码均为 0，未触发已知旧 Node conflict 竞态，无需重试。基线至交付头 git diff --check 通过。

开发阶段首次在子包直接构建 Host，报 TS2307（找不到 @aiclaw/host-adapter-sdk 声明）、连带 TS7006/TS7031 和 TS18048（supervisor 的 local 可能未定义）。改用根目录依赖顺序构建并提前解构开关后通过，未修改旧 Node 或 OpenClaw 包。

仅覆盖单机单写者、合成身份、短时回环、同实例目录冲突提示和两条可控适配器路径。频道使用新数据根，既有账本迁移、真实 Agent、模型凭据、后端、HuLa、多副本、Windows、断电、部署和发布均未验证。群准入、成员变更和撤权联调另属 #559。对无法取证的执行保槽，不作自动恢复执行或人工清槽。
