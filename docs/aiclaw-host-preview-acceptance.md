# AIClaw Host 双适配器增量验收

对应 [#555](https://github.com/huaaichat/aichatoverview/issues/555) 和 [插件/mock 增量协议 v1](aiclaw-mock-run-preview-v1.md)。基线为 `ae816d54e6e0e2648fec5d1d208f59e6f298c861`。原有 [#552 INLINE](aiclaw-host-inline-acceptance.md) 和 [#554 Markdown](aiclaw-host-markdown-acceptance.md) 与新增用例共用 Host 入口和持久终稿路径。

## 独立运行

完成下节构建后，在仓库根目录的第一个终端启动服务。保留该终端接收触发输入。

```bash
node packages/aiclaw-host/test/mock-server.mjs --stream
```

在第二个终端运行 Host。将 `PORT` 替换为 mock 输出的端口。配置和运行目录使用本次临时根，OAR 0.147.0 加载使用合成输入的可控 Runtime。

```bash
demo_root=$(mktemp -d)
export AICHAT_HOME="$demo_root"
demo_runtime="$(node --input-type=module -e 'console.log(new URL("./packages/aiclaw-host/test/streaming-runtime.mjs", import.meta.url).href)')"
cat > "$demo_root/config.jsonc" <<EOF_CONFIG
{
  "aiclawV2": {
    "origin": "http://127.0.0.1:PORT",
    "aiclawId": "a",
    "instanceSecret": "fixture-secret",
    "mockRunPreview": true,
    "mockMarkdownResult": true,
    "oarRuntimes": ["$demo_runtime"],
    "agent": {"adapterId":"aiclaw.oar","frameworkId":"streaming-fixture","cwd":"$demo_root","model":"fixture","permission":"full"}
  }
}
EOF_CONFIG
printf '%s\n' "$demo_root"
node packages/aiclaw-host/dist/cli.js start --config "$demo_root/config.jsonc"
```

Host 连接后，在 mock 终端输入 `{"deliveryId":"demo-1","roomId":"demo","text":"preview-normal"}`。mock 输出 `runId` 及该房间的合成 `reader`。第三个终端用这些值启动消费示例。

```bash
AICLAW_MOCK_READER=READER node packages/aiclaw-host/examples/preview-client.mjs http://127.0.0.1:PORT RUN_ID
```

看到正文、摘要和工具进度后，在第四个终端执行 `touch /tmp/你的临时目录/release-normal`。从触发起有 60 秒供测试夹具放行。消费示例用同一个 run 输出终稿。若改用 `preview-long`，使用独立的投递和房间并放行 `release-long`，示例会经 HTTP 下载和验证 262145 字节 Markdown 后再输出完整正文。清理时先终止 Host 和 mock，再删除本次临时根。直连 echo 的等价脚本用例可用 `node --test --test-name-pattern='^echo ' packages/aiclaw-host/test/preview.test.mjs` 执行。

## 干净离线复跑

Linux x86_64，Node 24.14.0，锁定 pnpm 11.9.0，Python 3 及 util-linux 的 `script`。在带有预缓存依赖的干净检出根目录执行。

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
pnpm --filter @aiclaw/host test:run
pnpm --filter @aichat/node --filter aichat-claw test:run
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
node docs/validate-aiclaw-mock-run-preview.mjs
git diff ae816d54e6e0e2648fec5d1d208f59e6f298c861 HEAD --check
```

单独复跑增量并获得本机时延和峰值，用 `node --test packages/aiclaw-host/test/preview.test.mjs`。测试运行真实编译 Host 入口和受管执行器。独立 HTTP/WS mock 监听 `127.0.0.1`，读者用合成令牌访问实际 HTTP。直连夹具扩展 echo 1.0.0 的 SPI 事件，完整终稿仍由 echo `run()` 生成。内置 OAR 通过公开 kernel 的可控 Session 运行同一份脚本。各进程使用临时目录和合成环境。

Host 74 项通过，含 #552/#554 的原 55 项和新增 19 项。原 Node 回归 1273 项通过、13 项跳过，OpenClaw 33 项通过。线上冻结契约、Markdown 附件 v1 与 run preview v1 的三套协议校验通过。新增校验覆盖 10 个增量向量、3 个控制样例、5 个读者错误示例及顺序、终态和容量。

## 进程证据

首个可见时延从 mock 发送 trigger 到独立 HTTP 客户端解码第一个正文事件计算，含冷启动执行器、探测及轮询。用例以文件栅栏暂停脚本，在终稿提交次数仍为 0 时收到正文、摘要和进度。尾帧用 HTTP 读取并验证后才释放已到达 mock 的终稿提交请求。每笔运行均为一次 prompt 和一条最终可见回复。

| 路径 | 终稿 | 首个正文增量 | WS 到达 / 接纳 | mock 每轮峰值 | 完整字节 |
| --- | --- | --- | --- | --- | --- |
| 直连 echo | INLINE | 461 ms | 9 / 9 | 9 个事件，369 B | 27 B |
| OAR | INLINE | 1502 ms | 9 / 9 | 9 个事件，369 B | 27 B |
| 直连 echo | Markdown | 718 ms | 10 / 9 | 9 个事件，369 B | 262145 B |
| OAR | Markdown | 1436 ms | 10 / 9 | 9 个事件，369 B | 262145 B |

表为单跑样本，时延随负载变化。INLINE 终稿为 `你好🚀\n接着 最后✅`（`\n` 表示实际换行），SHA-256 `66910e68b985d033d2eb184d876090e57b45c5074b7bbec7520bb3b7e7d4a78a`。Markdown 附有一个退化标记，原有发布路径只需 1 次整件 PUT，读者下载逐字节匹配，SHA-256 `ffba58a7418d037432dbc014b6b72b77481ec6ea5b030882c58a69ef2f1c102a`。

在单笔突发用例中，直连 echo 的 mock 峰值为 46 个事件、24306 B，OAR 为 48 个事件、25568 B。上限为每轮 48 个事件和 98304 B 的事件 JSON；mock 同时最多 32 个缓存 run，Host 同时最多 16 个增量 run。Host WS 发送前按 65536 B 阈值检查 `bufferedAmount`，fence 最多等待 250 ms。读者晚到时获取退化状态和随后完整终稿。样例中上下限的字节计数指事件 JSON，不含 WS 和容器开销。

| 两条适配路径均复验 | 断言 |
| --- | --- |
| 正文、公开摘要、工具及尾帧 | 同一 run 依次收到 9 个可见事件。覆盖中文、跨帧代理对、CRLF、工具成功与失败。原始内部推理、其他 turn、子代理、工具字段和问答未投影。终稿后重送旧帧及快照均被忽略。 |
| 重复、乱序和缺号 | 重复忽略，读端只获得连续前缀。旧代次帧被拒。换连且尾段缺号时回终稿，丢失首次终稿响应后 2 次 POST、1 次 prompt、1 条回复。 |
| 换连并丢失 fence 确认 | 已读前缀仍能读取，新连接接收尾帧。确认丢失时终稿已落盘。客户端重建状态仍引用原 run，最终为 1 次 prompt、1 条回复。 |
| 慢消费和 Markdown | 先读 Markdown 预览，再授权下载完整附件。突发期间不读预览，用例观测到有限缓冲退化，后续 INLINE 终稿完整。 |
| 并发和失权 | 两房独立 run，各执行一次。插件令牌、跨房、成员代次错误及错误方法被拒。运行中撤权后拒绝新事件和终稿，另一房仍正常发布。停用实例后读者拿不到既有投影。 |
| 退化 | Host 未启用、mock 未声明或返回错版时没有增量帧，终稿正常。另测只声明 `resume` 的适配器。显式公开字段混入合成凭据标记时清除预览。 |

## 边界

本轮覆盖 Linux、可控 OAR Runtime、独立直连 echo、回环 WS/HTTP 和可运行读者。OAR 0.147.0 通用 `reasoning` 未作为公开摘要来源。真实模型、Agent、Server、HuLa、Windows、线上协议映射、跨副本缓存与发布未验证。原 #552 及 #554 套件继续覆盖故障恢复、Host SIGKILL、终稿重投与持久附件。#556 负责业务问答。
