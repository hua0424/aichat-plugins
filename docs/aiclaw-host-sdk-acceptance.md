# #563 第三方适配器离线交付与验收

[伞仓任务](https://github.com/huaaichat/aichatoverview/issues/563) · [作者指南](aiclaw-host-adapter-quickstart.md) · [打包入口](../packages/aiclaw-host/compat/pack.mjs) · [外部兼容性向量](../packages/aiclaw-host/compat/compat.mjs)

基线为插件 #153 的合并点 `2bd491147c8e54874614dd717ac9897c7d61251e`。固定头、逐套结果与失败对照记录在关联 PR。仅普通 UID 的本机 Linux，使用 Node 24.14.0、pnpm 11.9.0、TypeScript 5.9.3、Python 3.12、util-linux script、GNU tar。预先具备相同锁文件的 pnpm store 和供应链校验缓存，使用实际 pnpm 11.9.0 可执行文件。pnpm 即使指定 --offline 也可能尝试请求锁校验元数据，安装和打包阶段用预载脚本拒绝 Node socket 连接。缺缓存时停止并检查离线环境。

## 从仓库制作 kit.tar 并独立验证

```bash
set -euo pipefail
base=2bd491147c8e54874614dd717ac9897c7d61251e
git merge-base --is-ancestor "$base" HEAD
git diff --check "$base" HEAD
git rev-parse HEAD
root=$(mktemp -d)
mkdir "$root/source" "$root/external"
git archive HEAD | tar xf - -C "$root/source"
cd "$root/source"
export COREPACK_ENABLE_NETWORK=0 pnpm_config_workspace_concurrency=1
export NODE_OPTIONS="--require=$PWD/packages/aiclaw-host/compat/offline.cjs"
node -v
pnpm -v
python3 --version
script --version
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build
pnpm lint
node packages/aiclaw-host/compat/pack.mjs "$root/kit"
sha256sum "$root/kit.tar"
unset NODE_OPTIONS
(cd "$root/external" && tar xf ../kit.tar && bash verify.sh)
```

仅将 kit.tar 复制到外部即可从头验证。author/ 和 lab/ 使用相对 file 覆盖，独立安装时 pnpm 可能把第一次导入的本地 tgz 计为 downloaded。检查两个 pnpm-lock.yaml 的 tarball 指向本地、HOME 下新建的 store 以及零注册表请求。外部执行只使用安装后的 bin、包根导出和 lab/ 配套 mock。工作目录、临时配置、日志、依赖安装树和锁定的本机路径都不再打包。

| 交付物 | 内容 |
| --- | --- |
| aiclaw-host-adapter-sdk-1.0.0.tgz | 3 文件，package.json、ESM 空运行入口、完整类型声明。没有 OAR 或 Host 依赖。 |
| aiclaw-host-1.0.0.tgz | 48 文件，清单、CLI、执行器、Host 及其声明。不导出内部子路径，不带 oar.d.ts、源码、映射、测试或示例。 |
| example-aiclaw-echo-1.0.0.tgz | 3 文件，清单、具名 adapter 和声明。另附 author/ 源项目。实际验收安装外部重新编译的版本。 |
| fixture-questions-1.0.0.tgz 与 lab/ | 仅合成身份使用的独立直连脚本、受控 OAR Runtime、回环 HTTP/WS mock、测试输入、严格类型消费与兼容性测试。 |
| dependencies.json、deps/ | 冻结安装中的 25 个离线依赖包，含 ws 8.19.0、OAR 0.147.0、ACP SDK 1.9.0、其 peer zod 4.1.8 和 TS。保留许可证，略去映射、测试、示例目录和 README。导出时展开 store 硬链接，检查归档内只有目录和普通文件。排除 OAR 可选后端。此集合用于本机验证。 |

verify.sh 内建 author 生命周期检查和 consumer.ts 正反类型检查。随后运行十项黑盒测试。echo 验证未启用、错版、默认选择、活会话复用、重启丢上下文、独立向量与重复投递。两路径共用三组断言，分别核对能力收窄、拒图零下载零打开、工具预览、同轮题卡与唯一消费、审批失败、旧引用恢复、重复 202 仍等待原 aborted，以及 next_message 和未协商行为。另验证缺具名导出、SPI 主版本不符及真实卸载。两项新增 Host 测试补充探测与 CLI 输出约束。

## 原入口与回归

继续在上述 source/ 目录中串行执行。真实 Host 使用独立回环 mock，合成账户和临时 HOME。支持设置 TMPDIR 为独立可写的临时目录。逐套单独记录退出码、用时和完整输出，失败时保留该轮并重跑完整套件。

```bash
for f in packages/host-adapter-sdk/dist/*.js packages/host-echo/dist/*.js packages/aiclaw-host/dist/cli.js packages/aiclaw-host/{examples,test,compat}/*.mjs
do
  node --check "$f"
done
for f in scripts/validate-aiclaw-*.py; do python3 "$f"; done
for f in scripts/validate-aiclaw-mock-*.mjs; do node "$f"; done
node --test --test-concurrency=1 packages/aiclaw-host/test/*.test.mjs
```

> 历史注记：旧 V1 包（`@aichat/node`、`aichat-claw`）与 `0.3.5` 契约校验器已于 `#584` 清理，如需复跑当时旧回归请切回 Git 历史 `a4b6784e`。

沿用十套协议，无新增线上扩约。原 195 项和新增 2 项同轮执行。包括 [INLINE](aiclaw-host-inline-acceptance.md)、[Markdown](aiclaw-host-markdown-acceptance.md)、[增量](aiclaw-host-preview-acceptance.md)、[问答](aiclaw-host-questions-acceptance.md)、[管理](aiclaw-host-management-acceptance.md)、[频道](aiclaw-host-channels-acceptance.md)、[群组](aiclaw-host-groups-acceptance.md)、[图片](aiclaw-host-images-acceptance.md)、[主动社交](aiclaw-host-social-acceptance.md)和[中断恢复](aiclaw-host-recovery-acceptance.md)。受管图片与主动社交正向测试在 Host 全套执行，外部包套件验证缺能力的边界。未测真实 Server、模型、账号、真实代理、部署、发布或跨平台行为。
