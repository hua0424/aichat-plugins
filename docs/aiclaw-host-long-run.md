# Linux Host 长任务回环验证

对应 [#568](https://github.com/huaaichat/aichatoverview/issues/568)。[T06 和 T10](aiclaw-server-v2-verification.md#t05t10-测试矩阵) 的正式双副本、连续四小时、两小时后撤权与 HuLa 联调留在 [#565](https://github.com/huaaichat/aichatoverview/issues/565)。

## 观察边界

普通 GO 没有整轮或空闲计时。静默和 WS 离线期间保留本地执行器、Session、attempt 与中断路径。ready 后按当前连接代次续报。探测仍限 5 秒，单次请求、问答、许可、认证和关闭继续使用原时限。

本地进程退出后继续接收 IPC 终帧。读到 EOF 仍无证据时转入恢复。终帧、异常身份或退出后的收尾最多等 2 秒，不能据此认定已停。只有归属正确、终态可信且单元已正常退出无遗留工作，或通过空闲复用验证，才释放槽。未确认停止时保留 recovering 和原槽，拒绝重跑、重置或报 stopped。无可信终稿的查询返回非终态 UNKNOWN_AFTER_RESTART。已核对执行身份的非空闲 completed 终帧可以独立形成 outbox，受撤权和结果校验约束。结果提交成功也不能解锁。

## 固定头复验

在仓根以普通 Linux 用户运行。预置 Node 24.14.0、npm 11.9.0、实际 pnpm 11.9.0 和冻结缓存（含元数据及顶层 lockfile-verified.jsonl）。将 AICLAW_PNPM 指向预置的可执行文件。以下仅编译本机代码和运行合成夹具，不需要业务账号、模型或部署。保留各次导出和日志，勿跨轮拼接。

```bash
set -euo pipefail
umask 077
base=40d1577cc3dc76f92223271deec2438c16be364e
head=$(git rev-parse HEAD)
git diff --check "$base" "$head"
# 历史基线对比（#584 已清理旧 V1 包；如需复核历史提交请切回 a4b6784e）
# git diff --exit-code "$base" "$head" -- packages/node pnpm-lock.yaml
out=$(mktemp -d)
echo "$out"
mkdir -p "$out"/{old,r1,fixed,tools,home/.cache,home/.local/share/pnpm/store}
cp -a "$HOME/.cache/pnpm" "$out/home/.cache/"
cp -a "$HOME/.local/share/pnpm/store/v11" "$out/home/.local/share/pnpm/store/"
for tool in node npm; do ln -s "$(readlink -f "$(command -v "$tool")")" "$out/tools/$tool"; done
host=packages/aiclaw-host
source "$host/compat/pnpm-check.sh"
check_pnpm "$PWD/$host/compat/offline.cjs"
ln -s "$checked_pnpm" "$out/tools/pnpm"
isolated() {
  env -i HOME="$out/home" PATH="$out/tools:/usr/bin:/bin" LANG=C.UTF-8 \
    COREPACK_ENABLE_NETWORK=0 pnpm_config_offline=true npm_config_offline=true \
    pnpm_config_manage_package_manager_versions=false pnpm_config_workspace_concurrency=1 "$@"
}
git archive "$base" | tar xf - -C "$out/old"
git archive 3946d244acbfdadee50279c162e7d6d462991f74 | tar xf - -C "$out/r1"
git archive "$head" | tar xf - -C "$out/fixed"
# 只给旧版加测试和观测点。保留原生产代码及锁文件。
cp "$out/fixed/$host/test/"{fake-runtime,execution-barrier,long-baseline}.mjs "$out/old/$host/test/"
cp "$out/fixed/$host/test/"completion*.mjs "$out/r1/$host/test/"
compile_export() (
  cd "$1"
  isolated env NODE_OPTIONS="--require=$PWD/$host/compat/offline.cjs" bash -ec '
    pnpm install --offline --frozen-lockfile --ignore-scripts
    pnpm build
    node --check packages/aiclaw-host/dist/cli.js
  '
)
compile_export "$out/old"
isolated node --test "$out/old/$host/test/long-baseline.mjs" | tee "$out/old.log"
compile_export "$out/r1"
# R1 预期三例失败，一例通过。核对下述状态与 POST 数。
red=0
isolated node --test --test-name-pattern='A4|mixed' "$out/r1/$host/test/completion.test.mjs" \
  | tee "$out/red.log" || red=$?
test "$red" = 1
compile_export "$out/fixed"
isolated node --test "$out/fixed/$host/test/completion.test.mjs" | tee "$out/completion.log"
isolated node --test "$out/fixed/$host/test/long-run.test.mjs" | tee "$out/quick.log"
isolated node --test "$out/fixed/$host/test/long-run.mjs" | tee "$out/realtime.log"
isolated bash "$host/native/linux-suite.sh" | tee "$out/suite.log"
```

## 如何读日志

- R1 反例在 exit 17 下都能查询到错误终态，各有一次结果 POST。前导 BOM 且已受理取消的 A4 返回 CANCELLED，未取消的 A4b 返回 FAILED/LOCAL_EXECUTION_UNAVAILABLE。合法 PNG 加非空文本返回 FAILED/INVALID_IMAGE_RESULT。退出 0 的图文混发对照按失败结算并释放槽。
- completion.test.mjs 单独核对原轮、换连及重启。未证停且校验失败、已撤权或有问答失败时，查询只有 runId、UNKNOWN_AFTER_RESTART 和 terminal=false。202 仅记录意图。合法终稿丢响应后比较两次提交的摘要、回复指针及唯一回复。新任务和重置的 RUN_BUSY 单独计数。已证停时，非法文本、混发、执行器先拒坏图分别报 LOCAL_EXECUTION_UNAVAILABLE、INVALID_IMAGE_RESULT、ADAPTER_FAILED。
- 写盘故障注入只加载到测试 Host。文件或账本替换抛错应停机，首次结果提交为零。重启仅在账本确已替换并且对应文件校验通过时补交。未登记文件或同长度损坏文件均不提交，保留原槽。

- 旧版预期复现成功时退出 0。2026-12-13 UTC 06:34:53–06:38:00，独立 OAR 夹具实测触发后 +117066 ms 仍为 RUNNING，+121301 ms 为 recovering，+186346 ms 仍为 UNKNOWN_AFTER_RESTART，槽保留。心跳抵达 +272、+2039、+60288、+120467 ms，之后无新增。GO、prompt、迟到返回、Session 关闭各一次，进程退出 0，结果 HTTP 和回复均为零。首轮依赖已被移除的 IPC 监听计数，后半段断言失败，改由 Runtime 独立记返回及关闭后完整重跑。
- 实时矩阵只有显式运行 long-run.mjs 才启用。每路五个独立根，直连与 OAR 都走真实 CLI、HTTP、WS、受管子进程和落盘。以触发前为时间原点，promptMs 为独立日志首次观察到 prompt 的毫秒数。beats 每项依次为接收毫秒、连接序号、状态和回环 runId。queries 记录只读查询时间与状态。counts 依次为绑定、GO、打开、prompt、中断、结果 HTTP、回复次数。比对同一 RunKey、执行器和返回指针，日志不含原始输入、身份或终稿。
- complete 与 orphan 等约 183 秒，采到跨界后的周期心跳。migrate、cancel、revoke 在 prompt 后约 115 秒断 WS，延后 6.5 秒放行回环换票，再查状态并完成、取消或撤权。受理中断至释放屏障期间验证仍忙。orphan 验证执行器异常退出、幸存后代继续写入、重启后拒绝重置，夹具随独立根清理退出。
- 常规套件运行同一矩阵的快速版，另验 IPC 断开但进程仍活、错误证据、可信终稿与异常退出、丢响应重投。可控钟只在测试预载中推进 Host tick 与回环接收时间，逐步经过真实 WS ping/pong 和查询。即时 QUEUED、RUNNING 两帧单列，+60 秒起 240 次周期心跳，含一次 Linux 采样失败。最后一次接收后 +180 秒仍活跃，+181 秒 mock 投影待确认，查询仍为 RUNNING，恢复帧单列，原轮完成。
