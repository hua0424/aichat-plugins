# AIClaw Host V2 INLINE 验收

工作项 [huaaichat/aichatoverview#552](https://github.com/huaaichat/aichatoverview/issues/552)。实现使用 Linux 上的 Node 24 ESM、Host SPI 1.0.0、echo 1.0.0 和固定的 `@botiverse/oar@0.147.0`。已有 `aichat start` 和 OpenClaw 插件入口继续运行旧协议。V2 从独立的 `aiclaw-host start` 入口启动。

## 干净工作区

在仓库根目录运行。离线复验使用已预缓存的锁定依赖、Linux、Node 24.14.0 和 pnpm 11.9.0。双候选交互测试使用 util-linux 的 `script`。

```bash
git rev-parse HEAD
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
node --check packages/node/dist/cli.js
node --check packages/claw/dist/index.js
node --check packages/aiclaw-host/dist/cli.js
pnpm lint
pnpm --filter @aiclaw/host test:run
pnpm --filter @aichat/node --filter aichat-claw test:run
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
git diff --check
```

测试启动实际编译产物 `packages/aiclaw-host/dist/cli.js`，Host 与执行器分别运行在独立 OS 进程中。HTTP/WS mock 在测试进程监听 `127.0.0.1`，独立记录授权、执行和结果计数。OAR 使用公开 registry、Session 和观察入口，假 Runtime 使用 OAR 的脚本 Session 生成运行记录。直连夹具包装固定版本的 SDK 示例 echo。两条路径均使用临时目录、合成配对信息和受控环境。mock 时钟可推进到交接的整 60 秒边界，或设置与 Host 相差 120 秒。

## 独立运行样例

在一个终端启动 mock。它打印 origin 和合成配对信息，并在 stdin 接受一行 JSON 触发。等待 Host 连接后输入 `{"deliveryId":"demo-1","roomId":"demo","text":"你好"}`。

```bash
node packages/aiclaw-host/test/mock-server.mjs
```

另一终端使用临时数据根与仓库中编译好的 echo。将端口替换为 mock 打印的端口。

```bash
export AICHAT_HOME="$(mktemp -d)"
mkdir -p "$AICHAT_HOME/node_modules/@example"
ln -s "$PWD/packages/host-echo" "$AICHAT_HOME/node_modules/@example/aiclaw-echo"
cat >"$AICHAT_HOME/config.jsonc" <<EOF_CONFIG
{
  "enabledAdapters": [
    {"id":"example.echo","package":"@example/aiclaw-echo","version":"1.0.0","export":"adapter"}
  ],
  "aiclawV2": {
    "origin":"http://127.0.0.1:PORT",
    "aiclawId":"a",
    "instanceSecret":"fixture-secret",
    "agent":{"adapterId":"example.echo","frameworkId":"echo","cwd":"$AICHAT_HOME","model":"echo","permission":"full"}
  }
}
EOF_CONFIG
node packages/aiclaw-host/dist/cli.js discover
node packages/aiclaw-host/dist/cli.js start
```

在 Host 数据根 `v2/<origin+实例摘要>/ledger.json` 中，以 delivery ID 核对 run、锁定版本、执行器身份、attempt、摘要及 outbox 确认。同文件多实例可将配置放入以实例 ID 为键的 `aiclawV2Instances`，然后分别以 `start --instance <实例ID>` 启动。实例共用默认地址表，显式地址各自生效。查看记录前应限制文件读取权限。独立 mock 是一次性夹具，单次进程内保留投递和发布状态。停机后可删除本次临时目录。

## 证据及边界

本次复验完成离线冻结安装，5 个包通过 build 和 lint，3 个入口通过语法检查。Host 21 项通过，其中原有 9 项和新增 12 项。Node 回归 1273 项通过、13 项跳过，OpenClaw 回归 33 项通过。静态协议校验通过 53 个 schema、22 个 HTTP 操作及 75 个 fixture。Markdown 结果扩约校验通过 4 个摘要向量、4 个无效编码、3 个线上示例及 15 个场景。

| 验收 | 证据 |
| --- | --- |
| 双执行路径 | echo 与 OAR 各完成一次 `exact/run-1`，各有 1 次 prompt、1 次关闭、2 次终稿 POST 和 1 个回复指针。覆盖丢 ACK、重复 trigger、整 60 秒、过期 ACK、丢 receipt、WS 换连、丢终态响应及 Host SIGKILL 重启。 |
| A · 空闲 echo | 固定的 `@example/aiclaw-echo@1.0.0` 在安装入口、配置及会话身份匹配时复用已确认空闲的执行器。两次同房投递得到 1 次 open、2 次 prompt、2 个独立 attempt 和 2 条回复。同房忙投递返回 `RUN_BUSY`。注入重复 GO、重复 start 和上一轮回调后，计数未增加。SIGTERM 后 close 计数为 1，Linux 进程组退出。重启、安装漂移及活体丢失分别验证了已结束且无法 resume 时，新投递返回 `LOCAL_EXECUTION_UNAVAILABLE`。 |
| B · 认证 | mock 与 Host 的时钟分别相差 −120 秒和 +120 秒时，均可 ready 并执行。真过期票据在 mock 被拒，初次认证及两次换票共 3 次 `ws.auth`，0 ready、0 prompt。重用已消费的票据收到 `WS_AUTH_FAILED`。profile 与取票 401 共用一次重登，合法 ready 重置预算。wrongProfile 和 wrongReady 均非零退出，0 prompt，日志仅包含已定义的阶段和原因。 |
| D · Profile 下限 | 触发版本、实例下限及缓存版本使用 BigInt 比较。有通知和丢通知两例均先保持 QUEUED，约 600 毫秒后发布新版并执行。探针期间抬升实例下限会重新锁定人设再提交 GO。持续版本落后及阻塞 GET 分别在本次测得的 5067 ms 和 5085 ms 时落盘 `FAILED/PROFILE_VERSION_UNAVAILABLE`，摘要为 SHA-256(`FAILED\nPROFILE_VERSION_UNAVAILABLE`)，查询返回同一终态，0 open、0 prompt、0 气泡。迟到更新及重启保留该失败，下一条新投递可获许可。 |
| 重启与占槽 | 重启收敛未提交 GO 的已绑定 QUEUED 为 `LOCAL_EXECUTION_UNAVAILABLE`。GO 已落盘、IPC 发送前杀掉 Host，重启读取 `UNKNOWN_AFTER_RESTART` 并保槽。同房下一投递返回 `RUN_BUSY`。OAR 的 prompt 后崩溃、Runtime 断流与运行中换连仍走原回归。 |
| 终稿补交、receipt 分批 | 把旧 epoch 的 POST 推迟到新 ready 后，mock 依次返回 404 与 200，载荷及持久摘要一致，1 条回复。当前 epoch 确认运行撤权后返回 404，之后换连仍停止补交。1120 条历史重查受 64 个在途恢复请求限制，新 ACK、丢 receipt 的新绑定及积压末尾的已绑定查询均可执行。NOT_FOUND 保留去重记录，0 prompt。 |
| 装载和输入 | 双 Codex 假适配器覆盖发现、非交互、默认与显式选择、同会话 resume、版本锁及双实例。实际 OAR 执行器收到只读检验后的 PNG，断流后按实读长度发送单段 Range。超过 50 MiB 的元数据、错误 Content-Length、错误摘要或 echo 不支持的图片均被拦截，0 prompt。 |
| INLINE | CRLF 规范化后，262144 字节发 INLINE，262145 字节保存在本机。两例共 1 条可见回复。#143 的 Markdown 结果附件协议单独运行静态向量校验。 |

本次验收覆盖 Linux 实际 Host、回环 mock、固定 echo 和 OAR fake。真实 Codex、OpenCode、模型、Server / HuLa 联调、Windows 进程树及超长结果的 HTTP 附件传输仍待各自验收。Linux 可复用范围限于固定的进程内 echo，受管单元检查安装锁、匹配的结束证据和可见后代及进程组。OAR 使用关闭及原 nativeRef 恢复路径。无法确认的执行结果保留槽，原生停止和人工 reconcile 仍有独立验收边界。
