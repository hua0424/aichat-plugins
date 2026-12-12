# AIClaw Host 业务问答离线验收

[任务 #556](https://github.com/huaaichat/aichatoverview/issues/556) 以 #146 合并点 `eebcfbd6917448cbdf681bf7bfdbdd67ee5bfe59` 为基线。[回环问答 v1](aiclaw-mock-questions-v1.md) 含协商、身份、时限与[正反向量](aiclaw-mock-questions-v1-examples.json)。Host、受管执行器和 CLI 使用 Linux 真实进程。独立 mock 监听 127.0.0.1，执行器只接触合成配置和输入。直连夹具仅导入 Node 内置模块，另一条路径在内置 OAR 0.147.0 包装器注册可控 Runtime，经公开 kernel、promptAndWait 和 answerQuestion 执行。

## 复跑

Linux x86_64，Node 24.14.0、pnpm 11.9.0、Python 3、util-linux script，锁定依赖已在本机缓存。在干净检出根目录依次执行。各套件顺序启动，避免 #555 已记录的旧包并行竞态。

```bash
git rev-parse HEAD
node -v
pnpm -v
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
pnpm lint
node --check packages/node/dist/cli.js
node --check packages/claw/dist/index.js
node --check packages/aiclaw-host/dist/cli.js
node --check packages/aiclaw-host/examples/preview-client.mjs
node --check packages/aiclaw-host/examples/question-client.mjs
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
node docs/validate-aiclaw-mock-run-preview.mjs
node docs/validate-aiclaw-mock-questions.mjs
git diff eebcfbd6917448cbdf681bf7bfdbdd67ee5bfe59 HEAD --check
pnpm --filter @aiclaw/host test:run
pnpm --filter @aichat/node test:run
pnpm --filter aichat-claw test:run
```

可单独执行 `node --test packages/aiclaw-host/test/questions.test.mjs`。问答套件 27 项，和原有 74 项一起执行。静态校验覆盖 3 个有效提交、4 个无效信封、7 个非法题组和 7 个非法答案。

## 交互消费

在第一个终端启动 `node packages/aiclaw-host/test/mock-server.mjs --questions`，保留标准输入。第二个终端在仓库根目录执行以下脚本，将 PORT 换成 mock 输出端口。

```bash
demo_root=$(mktemp -d)
export AICHAT_HOME="$demo_root"
demo_runtime="$(node --input-type=module -e 'console.log(new URL("./packages/aiclaw-host/test/question-runtime.mjs", import.meta.url).href)')"
cat > "$demo_root/config.jsonc" <<EOF_CONFIG
{
  "aiclawV2": {
    "origin": "http://127.0.0.1:PORT",
    "aiclawId": "a",
    "instanceSecret": "fixture-secret",
    "mockQuestions": true,
    "oarRuntimes": ["$demo_runtime"],
    "agent": {"adapterId":"aiclaw.oar","frameworkId":"question-fixture","cwd":"$demo_root","model":"fixture","permission":"full"}
  }
}
EOF_CONFIG
printf '%s\n' "$demo_root"
node packages/aiclaw-host/dist/cli.js start --config "$demo_root/config.jsonc"
```

Host 就绪后，在 mock 输入 `{"deliveryId":"demo","roomId":"room","text":"route"}`。第三个终端将 READER 与 RUN_ID 换成 mock 发给本轮模拟发起人的值，在 60 秒内运行并输入一行答案。

```bash
AICLAW_MOCK_READER=READER node packages/aiclaw-host/examples/question-client.mjs http://127.0.0.1:PORT RUN_ID
```

输入 `{"route":{"selected":["2"]}}` 得到“海岸行程”，选择 1 得到“园林行程”，输入 `cancel` 取消本轮。受理后可在临时根的 oar.jsonl 复核 write 和 consumed，v2 子目录的 ledger.json 查看原 run 的终稿。可用全新临时根在 Runtime URL 后加 `?mode=next_message`，同房依次发 text 为 next 和 coast 的两条不同 deliveryId，等第一轮可见再触发第二轮。

## 进程观测

单独运行的同轮样本以 trigger 发出为零点，含探测、执行器冷启动和 HTTP 读卡。每次使用独立 mock 的 run-1。先直接执行 30 次合成工具操作写入临时文件，预览到达上限并回退。此时等待原生调用，写回与终稿 POST 均为零。同房第二笔得到 RUN_BUSY，短时断开 Host WS，换连重读同一卡片，再对同卡并发发送三笔答案。每条路径返回一次 202 和两次 409。执行器侧核对同一 PID、nativeRef、attempt 和原请求 ID，Host 核对原 run 与唯一回复。

| 路径 | 首次读卡 | 原请求写回 | 夹具消费 | 观测到终稿 | prompt / 写回 / 可见终稿 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 零 OAR 直连 | 447 ms | 1005 ms | 1005 ms | 1238 ms | 1 / 1 / 1 |
| OAR 可控 Runtime | 1464 ms | 2075 ms | 2075 ms | 2228 ms | 1 / 1 / 1 |

- 禁用预览时，两个不同的选项驱动不同最终文本。复用旧卡提交到新 run 被拒。第三轮经原 Markdown 路径交付 262153 字节。每条路径合计 3 次 prompt、3 次写回、3 条回复。
- 两条 next_message 路径均先完成一条明确提示需新消息的回复，再以新投递、新 run 和同一上下文 resume，合计 2 次 prompt、0 次写回、2 条回复。普通问句只交终稿。
- 直连多题表单覆盖单选、多选、文本、其他选项、可选空对象、缺题及非法组合。OAR 另测多选标签映射与其他文本。原生 UserQuestionItem 未声明可选性，OAR 映射按必答处理。模拟读者异身份、旧成员、失权瞬间、撤回、超时、取消、旧卡和重启均有拒绝或关闭断言。历史、账本和普通事件日志排除题卡及答案。
- 写回异常只记 unknown。写出时执行器退出，重启仍为 1 次 prompt、1 次写回尝试、0 条终稿。待答时失去原调用或强杀 Host 保持 recovering 和占槽，0 次写回，无伪造续接。审批和敏感题分别得到 FULL_ACCESS_REQUIRED 和 INVALID_QUESTION，0 次写回。
- 首轮 OAR 审批夹具在同步取消发生后才登记等待，导致超时。改为先登记原请求再发布，复测已得到明确失败终态。

模拟能力只覆盖上述合成 Runtime 和直连 SPI。真实 Codex、OpenCode、其他 Agent、模型、后端、HuLa、Windows、发布和部署均留待后续。实际框架仍需证明完整权限配置、原生问题与当前 turn 的归属和消费语义。真实后端映射与跨端联调见 [#565](https://github.com/huaaichat/aichatoverview/issues/565)。
