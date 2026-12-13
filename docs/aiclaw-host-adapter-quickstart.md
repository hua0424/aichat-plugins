# AIClaw Host 适配器作者指南

面向 Linux、Node 24、pnpm 11.9.0。用 [SDK 1.0.0](../packages/host-adapter-sdk/src/index.ts) 直连自己的框架，或直接选择 Host 内置的 OAR 0.147.0。两条路径共用 Host CLI、持久执行和 Server V2。本文使用本地 tar 包、回环 HTTP/WS mock 和合成身份，未向 npm 发布。维护者制作离线包及复验见[验收记录](aiclaw-host-sdk-acceptance.md)。

## 从空目录跑通

准备可信的 `kit.tar`，在仓库外、上级没有 node_modules 的目录解包。需要 Bash、GNU tar、常用 Linux 命令和上述两个工具的实际可执行文件。请先确认在仓库外 `pnpm -v` 也是 11.9.0，避免自动下载。无需安装全局 tsc。先核对维护者给出的 SHA-256，再执行受信的脚本。

```bash
kit="$PWD/kit.tar"
sha256sum "$kit"
work=$(mktemp -d)
cd "$work"
tar xf "$kit"
bash verify.sh
```

[verify.sh](../packages/aiclaw-host/compat/verify.sh) 清空继承环境，建立独立 HOME 和 pnpm store。它在 author/ 仅安装 SDK 与 TypeScript，编译、导入并执行 echo，确认无法导入 Host 与 OAR。随后在 lab/ 安装 Host、mock 所需依赖及刚编译的作者包，严格检查声明并执行[兼容性套件](../packages/aiclaw-host/compat/compat.mjs)。期望十项通过，最后一项实际卸载作者包。重复整个流程请重新解包。

### 自己修改和安装

author/ 是可复制的完整 TypeScript 项目。保留相邻 deps/ 和 SDK tgz，或相应更新 pnpm-workspace.yaml 的相对 file 路径。安装清单中的 overrides 只负责离线解析，未绑定任何仓库 workspace。下面从**另一次新解包**开始，按步骤手动运行。

```bash
umask 077
export HOME="$PWD/home" COREPACK_ENABLE_NETWORK=0
mkdir "$HOME"
unset NODE_PATH PNPM_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_CONFIG_HOME
export NODE_OPTIONS="--require=$PWD/offline.cjs"
(cd author && pnpm install --offline --ignore-scripts && node_modules/.bin/tsc && pnpm pack)
cd lab
pnpm install --offline --ignore-scripts
pnpm add --offline --ignore-scripts ../author/example-aiclaw-echo-1.0.0.tgz
node_modules/.bin/tsc --noEmit --strict --target es2022 --module nodenext consumer.ts
unset NODE_OPTIONS
node --test --test-concurrency=1 compat.mjs
```

手动运行会跳过卸载，保留已安装包供调试。要测自己的直连包，把包名、版本、适配器 ID 换成自己的值，安装新 tgz，在 lab/smoke.json 填写确定性输入、期望终稿、能力和固定来源。保留 echo 作为对照。用以下命令单跑自己的适配器，验收发现、非交互配置、同 delivery 重投与唯一回复。

```bash
node --test --test-name-pattern='external author' compat.mjs
```

要复跑完整故障矩阵，保留随包附送的无模型脚本。也可在 lab/ 新建 subject.json，内容为 smoke.json 中的 pin 对象，指向已安装的受控测试包。按 fixture-questions 包内 question-direct.mjs 实现三个测试框架 same_run、next_message、unverified，使用同样的脚本输入、direct.jsonl 事件及 hold-end 屏障。运行 `node --test --test-name-pattern='shared SPI' compat.mjs`。共用断言分别驱动该测试包和内置 OAR 的 question-runtime.mjs。测试包只处理合成输入，请勿给真实代理发送故障脚本。

## 显式启用和选择

在 lab/ 运行本地 CLI。测试自动创建临时 config.jsonc。若要手动操作，在另一终端从 lab/ 启动 `node mock-server.mjs`，只使用它给出的临时回环 origin 和合成身份。按下面结构创建 lab/config.jsonc，替换端口及已授权的绝对 cwd。不要把配对信息复制到日志或提交。默认文件为 `$AICHAT_HOME/config.jsonc`，未指定数据根时使用 `~/.aichat`。包从**配置文件所在目录**解析。

```json
{
  "enabledAdapters": [
    { "id": "example.echo", "package": "@example/aiclaw-echo", "version": "1.0.0", "export": "adapter" }
  ],
  "aiclawV2": {
    "origin": "http://127.0.0.1:PORT", "aiclawId": "a", "instanceSecret": "fixture-secret",
    "agent": { "frameworkId": "echo", "cwd": "ABSOLUTE_CWD", "model": "echo", "permission": "full" }
  }
}
```

```bash
export AICHAT_HOME="$PWD"
node_modules/.bin/aiclaw-host discover
node_modules/.bin/aiclaw-host configure --adapter example.echo
node_modules/.bin/aiclaw-host configure --non-interactive
node_modules/.bin/aiclaw-host start
```

连接后在 mock 终端输入一行 `{"deliveryId":"one","roomId":"room","text":"你好"}`。mock 终端只打印触发，自动化 smoke 向量会核对回复。结束时停 Host，退出 mock。完成卸载可在 lab/ 用 `NODE_OPTIONS="--require=$PWD/../offline.cjs" pnpm remove @example/aiclaw-echo`，再执行 discover 和 configure --non-interactive，确认候选不可用、配置校验失败。停用时清理相应启用项、实例显式地址和默认项，保留账本。不要在忙碌或停止状态不明时换包。

- 安装不会自动启用。Host 只探测内置适配器和主人批准的精确版本，探测不建 Session。discover 只读，CLI 的 installationId 为指纹。启用 ID 不得重复或覆盖内置项。框架按 (adapterId, frameworkId) 区分。
- 新会话优先用 aiclawV2.agent.adapterId 与 frameworkId，其次读顶层 agentDefaults，例如 `{"echo":{"adapterId":"example.echo","frameworkId":"echo"}}`。显式值无效就失败。`configure --adapter` 校验并写该框架的默认，不覆盖实例显式值。同文件的实例共享默认。
- 首次未选时，仅交互式 configure 会保存唯一可用候选，或在两家都提供 codex 时列出包来源、版本、能力供选择。非 TTY、--non-interactive 及后台运行不读输入，须预设地址或默认。多个写者请依次保存。
- 原会话锁定原地址、包版本、安装身份、原生版本、目录、模型、权限和代次。卸载、换版本或移动安装目录都可能阻断继续使用。恢复可信原包、原位置、原生环境及原引用，重新启用并探测。更换默认只影响新绑定，不重跑已授权任务。不能恢复的上下文需要独立新会话或支持重置的已授权空闲换代。

## 复用内置 OAR

不用安装第三方适配器。移除 enabledAdapters，使用新数据根和新房间。保留同一个回环 mock 的连接参数。以下在 lab/ 从上述配置生成可执行的受控配置。

```bash
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { aiclawV2 } = JSON.parse(readFileSync('config.jsonc', 'utf8'));
Object.assign(aiclawV2.agent, { adapterId: 'aiclaw.oar', frameworkId: 'question-fixture', model: 'fixture' });
aiclawV2.oarRuntimes = [pathToFileURL('question-runtime.mjs').href];
writeFileSync('oar.jsonc', JSON.stringify({ aiclawV2 }), { mode: 0o600 });
JS
export AICHAT_HOME=$(mktemp -d)
node_modules/.bin/aiclaw-host discover --config oar.jsonc
node_modules/.bin/aiclaw-host configure --config oar.jsonc --non-interactive
node_modules/.bin/aiclaw-host start --config oar.jsonc
```

向 mock 输入 `{"deliveryId":"two","roomId":"other","text":"plain"}`。脚本终稿为“去哪里？”。包装器通过真实 OAR registry、kernel、promptAndWait 和 Session 处理受控 Runtime。真实安装需删除测试用 oarRuntimes，按已验证环境选择 aiclaw.oar/codex、实际模型、授权工作目录及完全控制。OpenCode 当前因完全控制未验证而拒绝探测。受控结果不能证明真实 CLI 的安装、授权、人设或恢复行为。

## 实现契约与降级

直接复制 [echo 源文件](../packages/host-echo/src/index.ts)。从 SDK 根入口 import type，导出具名 adapter，ESM 根 exports 提供 import 和 types。echo 的声明引用 SDK，因此将它声明为 peer 并在开发时安装同版本。SDK 无运行依赖。更换自己包的名称、ID、安装身份和探测规则，避免沿用 Host 只对锁定 echo 开放的空闲复用特例。实际签名以 SDK 为准，SPI 1 与 Server v2 版本独立。

| 环节 | 作者责任和失败处理 |
| --- | --- |
| 探测、打开 | frameworks 给能力上限，probe 返回布尔 ok、稳定的 nativeVersion 和 installationId、实际能力。验证模型、目录、权限、人设。open 只在 GO 后执行，再核对会话能力。拒绝漂移和无证据的恢复。 |
| 执行与预览 | 先订阅再发一次输入。按 RunKey 绑定根回合，seq 从 1 单调递增。text_delta、公开 thinking_summary、脱敏 tool 有界投影。未协商预览仅交终稿。禁止透传原始思考、参数、路径和输出。 |
| 业务问答 | 声明、探测及会话均为 same_run，具备 questions 和 answer 才能交原请求。written 仅表示写出，未知不重发。next_message 用 requiresNewMessage 结束本轮，由新投递继续。unverified 只交普通文本。审批请求失败 FULL_ACCESS_REQUIRED。 |
| 图片 | 在能力允许时只读取 Host 校验的临时 PNG/JPEG 路径。单图输出用本 attempt 的 Uint8Array 和 MIME。缺能力在 prompt 前拒绝，禁止悄悄丢图、传路径或 URL 作结果。 |
| 主动社交 | 只在协商且有 social 回调时使用。listRooms 返回本轮授权，写请求保持 requestId，发送图片还需 images。无回调禁用，不自行请求 Server。AI 发起的任务不能代真人回答。 |
| 中断、恢复 | cancel 针对原 key，requested 或 HTTP 202 只表示受理。Host 核验原 aborted 和执行单元停止才结算；自然结束按真实终态。evidence.ref 为 JSON.stringify([key.executionId,key.attempt])，可附 nativeTurnRef。未知保持 recovering 和占槽。close 仅清理。resume 用原 nativeRef 供另一许可的新 run，不重放历史、不接管活 run。echo 不支持跨重启恢复。 |

问答、增量、图片、社交、主动取消仍按既有回环协议显式协商。未协商时保留原 V2 行为和已有题卡取消边界。图片扩约及社交正向流程需要受管频道与群组，普通 start 不会开通它们。参见[验收和限制](aiclaw-host-sdk-acceptance.md)。

## 信任与凭据

仅安装审计过的包及其依赖，核验版本、来源、锁和完整性。安装、导入、探测和运行都可能执行同 UID 代码。子进程与类型系统不隔离文件或网络，同账户代码能读取该账户其他实例和模型的凭据。需要运行不可信代码时，应首先建立独立 OS 身份和文件、凭据及网络隔离。

Host 独占实例 secret、Bearer、WS ticket、附件下载授权和上传能力。适配器只接收必要任务资料与白名单环境；原生模型凭据独立管理。疑似泄露先停用实例、隔离主机，从可信设备轮换实例 secret、撤销旧会话，审查投递与披露记录。重新登录或换连接无法撤销旧 Bearer。按同 UID 范围检查其他实例与个人身份，分别撤销模型 API key、CLI 登录或 OAuth，再重建可信环境。轮换无法撤回已披露资料或证明旧任务已停。详见[信任边界](aiclaw-host-adapter-design.md#第三方包与-host-信任边界)。
