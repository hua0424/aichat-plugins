# AIClaw 适配器作者最小接入

直连作者只需要 [Host 公共 SPI](aiclaw-host-adapter-design.md#公共-typescript-spi)。以下是拟发布 SDK 的示例，可用设计中的类型块作为本地类型声明先核对。作为 npm 包时，编译为 ESM，把 `exports["."]` 指到编译后的模块，具名导出 `adapter`。以 `@aiclaw/host-adapter-sdk` 的 `1.0.0` 作为类型开发依赖，无需安装 OAR。这里的 SDK 包名、版本及配置键为实现约定。

```ts
import type { HostAdapter } from "@aiclaw/host-adapter-sdk";

export const adapter: HostAdapter = {
  spiVersion: 1,
  id: "example.echo",
  frameworks: [{ id: "echo", capabilities: ["textDelta"] }],
  async probe(config) {
    if (config.address.adapterId !== "example.echo" ||
        config.address.frameworkId !== "echo" ||
        config.model !== "echo" || config.persona) {
      return { ok: false, reason: "unsupported echo configuration" };
    }
    return { ok: true, nativeVersion: "1.0.0", installationId: "in-process",
      capabilities: ["textDelta"] };
  },
  async open(_config, _probe, target) {
    if (target.kind !== "create") throw new Error("echo has no saved session");
    let closed = false;
    return {
      capabilities: ["textDelta"],
      async run(key, input, emit) {
        if (closed || input.images.length !== 0) {
          throw new Error("echo requires an open text-only session");
        }
        emit({ seq: 1, kind: "text_delta", messageId: "echo", text: input.text });
        return { kind: "completed", text: input.text,
          evidence: { ref: JSON.stringify([key.executionId, key.attempt]) } };
      },
      async cancel() { return "not_active"; },
      async close() { closed = true; },
    };
  },
};
```

echo 在受管执行单元内同步回显，无工具、外部进程、后台任务或持久上下文。终态回执对应同一执行身份和 attempt，并由 Host 执行器确认同步调用已经退出。它不制造取消成功、历史恢复或图片处理的证据。验收使用无人设的 profile；有非空人设时探针拒绝启动，因为示例没有人设语义。

主人在本机显式安装并锁定作者包（如 `@example/aiclaw-echo@1.0.0`），在 Host 配置中批准固定导出，再以明确二元组选择该框架。以下展示启用项和地址，cwd 要换成本机已授权的目录。实际启用时还须从批准的发布元数据或锁文件核验真实 tarball SRI 并生成本机完整性锁。[包完整性和有界探测](aiclaw-host-adapter-design.md#包完整性和有界探测)。

```json
{
  "enabledAdapters": [
    { "id": "example.echo", "package": "@example/aiclaw-echo",
      "version": "1.0.0", "export": "adapter" }
  ],
  "agent": {
    "adapterId": "example.echo", "frameworkId": "echo",
    "cwd": "/srv/aiclaw/echo", "model": "echo", "permission": "full"
  }
}
```

在本机 `$AICHAT_HOME/config.jsonc`（默认 `~/.aichat/config.jsonc`）可为只指定框架的新会话保存默认，例如：

```json
{
  "agentDefaults": {
    "codex": { "adapterId": "aiclaw.oar", "frameworkId": "codex" }
  }
}
```

交互首次配置时，唯一启用且可用地址自动保存，多候选由主人按来源和能力选一次。daemon、非 TTY 和 `--non-interactive` 不读 stdin，无人值守预填该框架默认或该实例的完整显式地址。示例中的显式 `agent` 地址优先；已锁会话保持原版本。卸载或失效须显式修复，装新包不会切换。见 [选择与迁移规则](aiclaw-host-adapter-design.md#框架发现与本机默认选择)。

主人启用第三方包等同信任同账户本机代码。作者只消费 SPI 传入的任务资料和本地附件，用最小环境启动框架。Server 凭据、票据、下载授权与上传能力由 Host 保管。详见 [第三方信任边界](aiclaw-host-adapter-design.md#第三方包与-host-信任边界)。

内置路径使用同一 Host 入口和配置结构。分别选择 `aiclaw.oar/codex` 与 `aiclaw.oar/opencode`，填写对应的已验证安装、目录和模型。包装器内部按 [OAR 固定映射](aiclaw-host-adapter-design.md#oar-01470-包装) 选择 Runtime；第三方 echo 包的模块依赖树与该包装器无关。

1. 把本机配置指向 [同一回环 mock Server](aiclaw-server-v2-verification.md#双适配器共用契约)，用独立数据根先跑 echo，再跑内置 OAR 包装契约。
2. 用相同的 trigger、receipt 与最终结果向量。记录 probe、Session 创建/恢复、GO、唯一 prompt、事件和终止证据，核对 V2 WS/HTTP 只有冻结帧，最终结果仅发布一次。
3. 接有状态框架时，实现可证明的 resume 和 cancel，分别验证上下文恢复及回合终态/进程树。需要图片或业务问答时再声明并验证相应能力。用脚本夹具覆盖拒绝、未知与迟到路径，保留 [故障场景](aiclaw-server-v2-verification.md#t05t10-测试矩阵) 的零重跑断言。
