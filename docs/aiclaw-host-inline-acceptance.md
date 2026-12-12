# AIClaw Host V2 INLINE 验收

工作项 [huaaichat/aichatoverview#552](https://github.com/huaaichat/aichatoverview/issues/552)。实现使用 Linux 上的 Node 24 ESM、Host SPI 1.0.0、echo 1.0.0 和固定的 `@botiverse/oar@0.147.0`。已有 `aichat start` 和 OpenClaw 插件入口继续运行旧协议。V2 从独立的 `aiclaw-host start` 入口启动。

## 干净工作区

在仓库根目录运行。初次安装从 npm registry 预备锁定依赖，编译和运行验收时无需模型账号、真实 Server 或外网。已预缓存依赖时可将安装命令改为 `pnpm install --offline --frozen-lockfile`。本机验证用 Node 24.14.0、pnpm 11.9.0 和 Linux，双候选交互测试使用 util-linux 的 `script`。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm lint
pnpm --filter @aiclaw/host test:run
pnpm --filter @aichat/node --filter aichat-claw test:run
python3 docs/validate-aiclaw-contract.py
python3 docs/validate-aiclaw-mock-markdown-result.py
```

测试启动实际编译产物 `packages/aiclaw-host/dist/cli.js`，Host 与执行器分别运行在独立 OS 进程中。HTTP/WS mock 在测试进程监听 `127.0.0.1`，其 ledger 和计数不依赖 Host 源码。OAR 使用公开 registry、Session 和观察入口，假 Runtime 使用 OAR 自带的脚本 Session 生成真实 OAR 记录。直连夹具包装 SDK 示例 echo 来计数。双方安装目录、凭据、用户目录、PATH 和输入材料均为临时数据。mock 时间由测试推进，可在一次实际 WebSocket 交接中命中整 60 秒边界。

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

| 验收 | 证据 |
| --- | --- |
| 双执行路径 | `exact/run-1` 在两套隔离夹具中各一次执行器 prompt、一次关闭、两次终稿 POST、一个回复指针。丢 ACK、重复 trigger、整 60 秒、过期 ACK、丢 receipt、WS 换连、丢终态响应、Host SIGKILL 重启走真实回环连接。 |
| 重启与未知占槽 | `crash` 在 prompt 落计数后杀 Host，重启查询 UNKNOWN，同房后续投递以 RUN_BUSY 收尾。另一房的 `unknown` 模拟 Runtime 断流，两房累计两次 prompt、一次关闭、零回复。活 attempt 换连另测，保持同一 RunKey。 |
| 装载和最小传参 | 两个假包声明 `codex`。覆盖唯一候选交互保存、双候选发现、无终端配置及默认更换、显式覆盖、同会话 resume 和版本漂移。OAR 和直连日志检查环境白名单和独立调用记录。包是主人信任的同 UID 代码。 |
| 授权、版本和媒体 | 错 profile/ready 身份、未关联 receipt 零 prompt，配置版本任意精度比较后执行。mock 验证错实例、撤销、Range 和有权读取。实际执行器收到只读校验后的 PNG 路径；断流后按实际已读长度发单段 Range 并复核总长及摘要。坏摘要或 echo 不支持时不 prompt。 |
| INLINE | CRLF 规范化与多字节正文，恰好 262144 字节发 INLINE，多一字节保存在本机且零成功回复。#143 使用独立 Python 校验运行固定摘要、编码、上传引用和恢复样例。超长结果的 HTTP 上传、下载、配额和重启恢复仍需该扩展的独立运行验收。 |

真实 Codex、OpenCode、模型和 Windows 进程树没有本票真机证据。OpenCode 组合暂在探针中关闭，后续可用单一批准的 OpenCode 版本核验完全控制、隔离进程退出和原会话恢复后决定准入。Linux 当前用执行单元创建身份、进程组、观察得到的后代和 OAR 隔离退出记录取证，无法确认时保留槽。echo 示例在一次关闭后的会话不能恢复原上下文。原生停止与人工 reconcile、同轮问答以及真实 Server / HuLa 联调仍有独立待验边界。
