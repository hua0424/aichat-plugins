# #564 原生安装和发布预演

[任务](https://github.com/huaaichat/aichatoverview/issues/564) · [恢复](aiclaw-host-recovery-acceptance.md) · [独立 SDK](aiclaw-host-sdk-acceptance.md) · [适配器边界](aiclaw-host-adapter-design.md)

固定 SHA、单轮计数、散列、失败对照和各端状态逐轮记录在关联 PR。Linux、macOS、Windows 分别验收。Windows 目标为原生 x64，排除 WSL。无需 GitHub Actions。只在普通用户的独立短路径临时目录使用本地磁盘、合成 HOME 和回环 mock。禁止对接账号、真实框架、模型或在线服务。脚本不写全局 npm 配置。不要共享原始日志、用户目录或 kit。

## 1. 构建机

使用 Node 24.14.0 官方发行版及其 npm 11.9.0、实际 pnpm 11.9.0 可执行文件、Git 和预热的本平台冻结依赖缓存（包括 pnpm 供应链元数据）。TypeScript 5.9.3 来自锁。pnpm 代理可能根据项目自动切换版本，先在仓外核验。非标准 Node 布局可将 NPM_CLI 指到对应 npm/bin/npm-cli.js。Windows 构建另需 .NET Framework 4.x Framework64/v4.0.30319/csc.exe，仅在构建时编译 Job.cs。消费机只运行成品。macOS 需系统 /bin/ps 和 /usr/sbin/sysctl，Linux 需 /proc、/bin/ps，只有 Linux 本机 reconcile --stop 另需 /usr/bin/python3 和 pidfd。

从插件仓固定提交导出，无需全量回归即可独立复验。将 SHA 替换为 PR 给出的完整 40 位头。执行前清除外部 Node 预载、代理和 npm 认证环境变量。已有依赖缓存须属于本次授权的测试环境。缺缓存时补齐受信缓存再从新目录开始。pack 只接收本机平台名，拒绝跨平台代跑。

Linux / macOS 使用 Bash，在相应原生主机设置 platform 为 linux 或 darwin。

```bash
set -euo pipefail
platform=darwin # Linux 用 linux
export SOURCE_SHA=SHA
test "$(git rev-parse HEAD)" = "$SOURCE_SHA"
root=$(mktemp -d)
mkdir "$root/构建 src" "$root/temp"
export TEMP="$root/temp" TMP="$root/temp" TMPDIR="$root/temp"
git archive "$SOURCE_SHA" | tar xf - -C "$root/构建 src"
cd "$root/构建 src"
export COREPACK_ENABLE_NETWORK=0 pnpm_config_workspace_concurrency=1 pnpm_config_manage_package_manager_versions=false
export NODE_OPTIONS="--require=\"$PWD/packages/aiclaw-host/compat/offline.cjs\""
node -e 'if (!require.cache[require.resolve(process.argv[1])]) process.exit(1)' "$PWD/packages/aiclaw-host/compat/offline.cjs"
(cd "$root" && test "$(pnpm -v)" = 11.9.0)
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm --filter @aiclaw/host... build
unset NODE_OPTIONS
node packages/aiclaw-host/native/pack.mjs "$platform" "$root/kit" 2>&1 | tee "$root/build.log"
node "$root/kit/consume.mjs" "$platform" "$SOURCE_SHA" 2>&1 | tee "$root/consume.log"
```

Windows x64 使用普通用户 PowerShell，保留包含空格和中文的构建目录。需要系统 Windows PowerShell 5.1 供只读占用夹具使用。构建机的 Framework csc 使用 /debug-，核对 job.exe 的 MZ、SHA-256、白名单、无 PDB、无明文及 UTF-16 路径。完整 PE 审计和签名留到发布前。以下整段须在 Windows 原生执行。Linux 的带引号预载解析仅是独立对照。

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $names = 'SOURCE_SHA','NODE_OPTIONS','TEMP','TMP','TMPDIR','COREPACK_ENABLE_NETWORK','pnpm_config_workspace_concurrency','pnpm_config_manage_package_manager_versions'
  $prior = @{}
  foreach ($key in $names) { $prior[$key] = [Environment]::GetEnvironmentVariable($key,'Process') }
  $root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N').Substring(0,8))
  Push-Location
  try {
    $env:SOURCE_SHA = 'SHA'
    if ((git rev-parse HEAD) -ne $env:SOURCE_SHA) { throw 'wrong head' }
    $src = Join-Path $root '构建 src'
    New-Item -ItemType Directory -Path $src,"$root/tmp" | Out-Null
    $env:TEMP = $env:TMP = $env:TMPDIR = "$root/tmp"
    git archive -o "$root/src.tar" $env:SOURCE_SHA
    if ($LASTEXITCODE) { throw 'archive' }
    tar -xf "$root/src.tar" -C $src
    if ($LASTEXITCODE) { throw 'extract' }
    Set-Location $root
    $env:COREPACK_ENABLE_NETWORK = '0'
    $env:pnpm_config_manage_package_manager_versions = 'false'
    $env:pnpm_config_workspace_concurrency = '1'
    $offline = (Resolve-Path "$src/packages/aiclaw-host/compat/offline.cjs").Path.Replace('\','/')
    $env:NODE_OPTIONS = '--require="' + $offline + '"'
    node -e 'if (!require.cache[require.resolve(process.argv[1])]) process.exit(1)' $offline
    if ($LASTEXITCODE) { throw 'offline preload' }
    if ((pnpm -v) -ne '11.9.0') { throw 'use preinstalled pnpm 11.9.0' }
    Set-Location $src
    pnpm install --offline --frozen-lockfile --ignore-scripts
    if ($LASTEXITCODE) { throw 'install' }
    pnpm --filter '@aiclaw/host...' build
    if ($LASTEXITCODE) { throw 'build' }
    Remove-Item Env:NODE_OPTIONS
    node packages/aiclaw-host/native/pack.mjs win32 "$root/kit" | Tee-Object "$root/build.log"
    if ($LASTEXITCODE) { throw 'pack' }
    node "$root/kit/consume.mjs" win32 $env:SOURCE_SHA | Tee-Object "$root/consume.log"
    if ($LASTEXITCODE) { throw 'consume' }
  } finally {
    Pop-Location
    foreach ($key in $names) { [Environment]::SetEnvironmentVariable($key,$prior[$key],'Process') }
  }
}
```

## 2. 消费机核验

可在同平台和架构下另开全新临时用户目录独立执行最后一条 node 命令。输入为本次受信 kit 和相同 SHA。先核对 manifest.json 与构建记录中的 Host、SDK、夹具 SHA-256。仅保留两段脱敏输出、manifest.json、系统版本、CPU 架构、命令退出码和未满足项。失败时隔离该轮，修复后从头再跑。仅脚本输出的 PASS 行可作分项证据。

- 核对完整 SHA、系统和架构、Node/npm，记录是否另有本机工具链。消费 PATH 只给 Node，逐项尝试运行 12 个编译命令，必须全部 ENOENT。Windows 另报 Framework 编译器是否存在于磁盘。受限 PATH 可以验证安装过程无需调用编译器，不能证明机器未安装编译器。若需要零工具链主机，单列裸机复测结果。
- R2 从解析后的依赖根逐文件复制并保留执行位，过滤 node_modules、测试、示例和 map，拒绝子树链接。每个 tgz 用公开 tar 接口读取，拒绝链接、重名和越界。源清单对比 28 包的路径、长度、SHA-256，每次安装另核 27 包，明确查 zod/index.js 和 OAR dist/forms/types.js，并在消费目录导入 zod、OAR、SDK、Host。中文和空格临时路径、空缓存、无工作区、禁联网、忽略生命周期脚本。npm install 只接收本地 tgz，省略可选后端，检查实际安装的 27 个包版本、本地来源和 SHA-512 完整性字段。测试 SDK、Host 根导入并拒绝内部子路径。官方 npm .cmd 使用固定命令实跑 doctor，校验模板摘要、版本、目标和 shebang，追加批处理命令应拒绝。执行受控工具时用已核验的 node 与 JS 路径、独立参数传递中文、空格和 &。
- doctor 只测本机适配器发现和显式选择，隐藏私有路径。非交互 configure 后，start --stop-on-eof 监听监督者私有 stdin 的 EOF。每实例独立 SQLite BEGIN EXCLUSIVE，竞争者 ALREADY_RUNNING，强杀原 Host 后立即重启。直连探测超时后核对三个 PID 消失和零打开。第三方与 OAR 0.147.0 在独立 Host 进程中分别执行，真实 HTTP/WS 回环 mock 只发合成投递。检查执行器、子、孙的父子关系和两轮写入、POSIX 同组或 Windows Job 至少三个成员。放行后核对两条预览、一次同轮回答、终稿及三者退出。
- 正常重启后强杀执行中 Host，检查原执行器退出、recovering、held、未知证据、RUN_BUSY、无二次执行。活跃写者或证据不足拒绝 --stop。升级和回退后用原配置、同一回环地址和账本重启，继续保槽。卸载检查 bin、shim 和包消失，私有数据仍在，最后清理本轮临时用户。
- POSIX 只支持留在专用进程组内的可信框架。已观测仍活跃的直接子进程会阻止成功。超时只在原子进程创建身份、父子和专用组匹配时终止该组。macOS 的 ps 创建时间精度为秒，不能用于离线处置。Windows 以挂起方式创建、加入禁止 breakaway 的匿名 Job，核对成员和创建时间后才恢复。私有管道握手后才发 GO，启动器监控 Host 管道，关闭最后句柄回收 Job。正常结束必须核对退出码和零成员。重启无法取得原句柄时 macOS / Windows 只读返回 unknown，保槽且不按 PID 停止。Linux 原有 pidfd 处置仍要求本机写锁和正面归属。外部 daemon、逃逸后代和同 UID 恶意代码不在保证范围。
- 配置必须在用户私有目录。POSIX 实例根 0700，Windows 保护实例根 DACL 并限制为当前用户继承。附件按只读属性或 0400、文件类型、单链接、文件身份、大小和摘要校验，从已校验描述符读取上传。按上限每件最多额外缓存 50 MiB 加 Blob 副本。Windows 文件 fsync 后同目录替换，未提供目录 fsync 的断电保证。

### R2 故障取证

- 并发只读循环与连续落账同时运行，至少观察四个不同的完整账本，跨强杀重启继续读取。Windows 再用 FileShare.ReadWrite 拒绝替换，要求启动失败可见、原账字节一致、没有 tmp 残片。Windows 文件共享冲突仍待原生验证。当前未加重试，也不删除目标、复制覆盖或重放业务。若捕获真实瞬时冲突，单独保留原始失败，评估同目录已同步关闭临时文件的短退避。
- Job 诊断取样与空闲验证各用独立请求编号。超过一秒未知，迟到回包不得认证另一次空闲，缺证保槽。正常三代退出与强杀分开。Linux、macOS 强杀时验证活跃执行器退出，单独探测硬超时覆盖三代。Windows 强杀前另外要求活跃子孙、双采样及 Job 成员数，强杀后检查三个 PID 消失。无原生证据前不得勾选。
- R1 复核 28 包含 172 个硬链接，原冒烟没有察觉 npm 缺件，原结果不能证明包完整性。旧 Node 评审轮 1272 通过、1 失败、13 跳过。#154 干净对照的 native-driver.test.ts 单文件复现 343 行 conflict（41 通过、1 失败），只统计到一个 .env 条目。基线全套 1273 通过、13 跳过。未改旧包。R2 开发侧两次完整轮各自单文件 42/42，全套均为 1272 通过、1 失败、13 跳过，退出 1。审查侧独立通过另记，详见 PR #155。

## 3. 发布检查与变更记录

1.0.0 候选增加 macOS 进程组、Windows Job、npmNodeBin、doctor、监督退出和原生发布预演。保留 Host 与 SDK 的根 ESM 和类型入口、SPI 1、旧 Node/OpenClaw 包。仓库锁不变。候选按 OS 单独制作，Host 仅含清单、编译 JS 和声明（排除 oar.d.ts）、对应平台辅助文件。SDK 仅含清单及 index.js、index.d.ts。开发依赖、脚本、工作区协议、测试、日志和源码映射不进候选。24 个运行依赖版本和上游许可文件清单在 manifest.json，来自冻结树，声明范围为 MIT、ISC、Apache-2.0、BSD-2-Clause、BSD-3-Clause。离线测试依赖与夹具单独存放。

@aiclaw/host 和 @aiclaw/host-adapter-sdk 维持 private 与 UNLICENSED。未获 scope 权属、版本可用性、许可证授权、二进制签名、全平台复测与发布授权。禁止发布这组三端同名同版本的预演包。正式发布前需确定统一装载各平台辅助文件的方式或单独平台依赖，复核上游授权与 notices、完整性、optional 依赖策略和实际 registry 解析，再独立审批。

回退演练在本地同源 1.0.0 与 1.0.0-rc.0 之间切换，验证包替换和状态保持。无已发布历史版本可作跨版本迁移验证。实际变更前停止服务、备份私有配置和完整状态、保留原包与锁。验证目标版本与账本兼容后按散列安装、doctor、启动并检查会话锁。异常时停机、恢复原版本与依赖锁。已有 GO 或未知槽不得覆盖成旧快照、重发输入或强解锁。卸载包不删除状态。

## Linux 完整串行回归

同步 [#156](https://github.com/hua0424/aichat-plugins/pull/156) 后以 `f779d3ede84275cc2bfabe243f5e3be5457470e7` 为差异基线，核对 `git diff --exit-code f779d3ede84275cc2bfabe243f5e3be5457470e7 HEAD -- packages/node pnpm-lock.yaml`。同一轮应覆盖 SDK 外部兼容 10 项、三次安装逐文件比对、十套协议、Host 206 项、native-driver.test.ts 单文件 48 项、旧 Node 全套 1279 项通过及 13 项既有跳过、OpenClaw 33 项。单文件与全套单列，要求零失败、无新增跳过。[主线独立复验](https://github.com/huaaichat/aichatoverview/issues/566#issuecomment-7666477747) 仅作对照。

另需 Python 3、util-linux script、GNU tar、实际 pnpm 11.9.0。两个 Linux 入口都在仓外空目录、无联网和自动切版环境预检真实 pnpm，并在隔离环境再核。若 PATH 仅有错误版本，先指定 `export AICLAW_PNPM=/absolute/path/to/preinstalled/11.9.0/bin/pnpm`，不自动安装。仓根执行 `bash packages/aiclaw-host/native/linux-suite.sh`。从当前提交干净导出，在单个临时目录留存 summary、SHA256SUMS、各 suite 本机原始日志、#563 kit.tar 和 native 目录。检查每条 exit=0 和实际断言数。十套协议沿用现有入口，未新增服务器协议。该命令不改变工作区或仓库设置。
