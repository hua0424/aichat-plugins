# AIClaw Host agent 适配器详设

与 [Server V2 详设](aiclaw-server-v2-design.md) 同属实施基线。本页取代 0.3.5 §6、§6.1 的「所有框架都注册到 OAR」以及 V2 原「生产执行路径必经 OAR Registry」和「fake 必须注册进 OAR」假设。历史归档保留。Host 只维护一套执行、会话和结果状态机。首期内置 OAR 适配器，复用其已适配的框架。第三方可以实现本页公开 SPI 直连框架，安装到 Host 即可使用，OAR 注册和依赖均为可选。

| 层 | 责任 |
| --- | --- |
| Server V2 传输 | 沿用冻结 03 与 #544 的 HTTP、WS、鉴权、投递及结果事务。维护 Server 权威身份、成员代次与可见性。 |
| Host | 配置锁、会话代次、持久交接、执行槽与 GO；围栏、终止取证、脱敏历史、最终结果及 outbox。两类适配器使用同一入口。 |
| 本机公开 SPI | 发现框架、探测能力、创建/恢复 Session、一次执行、公开事件、原请求答复和停止证据。OAR 包装器转换 OAR 语义，直连包转换原生语义。 |

SPI 版本独立于 Server 的 `{v:2}`。地址、能力、本地事件、原生引用、停止证据不进入 ACK/结果或新增 WS 帧；现有 `runtimeHint` 保持原语义，不参与路由。冻结 03 上线只允许既有终稿、状态及读接口。同轮问答、实时文字/工具、发起人取消及图片体验仅做 SPI、内部事件和隔离验收，待相应跨端扩约签认后再开放。完全控制是本机受信配置的准入条件，业务问题不能代替权限审批。

## 加载、寻址和配置锁

- Host 自带 `aiclaw.oar` 注册项。启动按本机主人明确启用清单解析第三方 ESM 包的固定版本、完整性锁和具名导出 `adapter`。npm 安装由主人显式执行，Host 禁止在线自动安装、扫描目录自启、远端指定模块或从消息动态 import。包在受管进程内运行，拥有获准的本机权限。完整性来源和探测时限见下节。
- 本设计拟发布 Node 24 ESM 的独立 npm 类型包，示例名 `@aiclaw/host-adapter-sdk`，首个版本 `1.0.0`，发布前确认 scope 所有权。作者按该主版本编译，固定测试用 SDK 版本。Host 校验锁定包版本、ESM 导出形状及 `spiVersion === 1`，拒绝缺项或未知 ABI；兼容增量字段由 SDK 在同主版本演进。OAR 版本由内置包装器单独锁定。
- 适配器 ID 全局唯一，框架 ID 在该适配器内唯一，使用精确二元组 `(adapterId, frameworkId)`。重复 ID、未知地址或校验失败直接拒绝对应装载，原内置项无法被覆盖；不同适配器可提供同名框架，配置必须写全地址。发现只列显式启用项及探测结果，选择规则见下节。恢复原代次需要原包与原框架版本，否则报告不可恢复。
- 会话代次锁定地址、适配器版本、原生版本与安装身份、规范化本机工作目录、模型和权限模式。run 在 Server receipt 与 profile 下限校验后锁定实际 configVersion 与 persona 快照，连同会话配置和能力快照在 GO 前落盘；已运行任务不受配置、探测和包更新影响。后续 run 可以采用新的 persona，前提是经探针可在原代次生效，不能确认时拒绝启动。冻结 03 无远程配置选择和重置接口。对现有代次改框架、目录、模型或版本须等已授权的空闲换代方案，忙或恢复不明时禁止换代和切包重跑。
- `frameworks[].capabilities` 给能力上限，`probe` 按平台、安装身份、版本及配置验证可用范围，Session 握手只能继续缩小，缺失即禁用；仅凭声明或方法存在不启用能力。探针校验安装、模型、工作目录和完全控制；正式打开后再核对真实身份与能力，漂移时不给 prompt。可选能力按下文降级，必需条件失败走本地诊断及 V2 已签认的结果映射。

### 框架发现与本机默认选择

- **发现**只读列出该框架的已启用地址、来源（内置或包名、锁定版本和安装身份）、探测可用性及原因、探测后的能力与限制。安装包或刷新探测均不改变默认项，也不创建会话。候选须由主人启用且通过当前拟用配置的探测与必需条件。
- **首次配置或启用某框架**且没有既有选择时，唯一可用候选自动选定并保存。多个可用候选时向主人列出来源和能力对比，交互选择一次并保存。daemon、非 TTY 或带 `--non-interactive` 的入口均不读取 stdin。无人值守须预填完整默认或实例显式地址，经校验后采用。交互配置入口才执行首次自动选定及保存。无人值守未预填时只返回该框架的配置未就绪。多选未决只阻断该框架未指定地址的新会话，其他框架照常。零候选时报告框架及缺失、未启用或探测失败等原因，保留零执行。首次选择由本机配置入口完成，收到业务消息时不弹选择或审批。
- **持久化**沿用 `$AICHAT_HOME/config.jsonc`（默认 `~/.aichat/config.jsonc`）。校验字段、ID、键与 frameworkId 一致、启用及锁定来源和探测结果。默认项供使用同一配置文件的实例共用，各实例可显式指定不同的完整地址，新会话优先取本实例显式值。
- **并发写入**。所有协作写者（daemon、CLI 及配置迁移）对规范化配置路径使用同一个跨进程 OS 排他锁，锁定同目录稳定的旁路锁文件，在 POSIX 使用 OS 文件锁，在 Windows 使用等效的文件区域锁。锁文件不随配置改名或删除，键不依赖实例数据根。不存在的配置使用规范化父目录和固定文件名；拒绝绕开锁身份的路径别名。读候选时记录完整原始字节 SHA-256（包含空白、注释、BOM 和换行）或独立的「文件缺失」标记。锁内重读比较，发现文件初建、注释编辑或任意漂移即返回配置冲突并提示重读，任何首次并发选择均不得覆盖先落盘者。按 JSONC 文本范围更新目标键并保留其他键与注释，初建从空对象生成。校验完整新内容，以同目录私有权限临时文件写入并刷盘，替换前再比较原始字节，原子替换后在平台支持时同步父目录，最后释放锁。替换前失败保留旧文件并清理临时文件；替换后刷盘异常须返回持久性未知并重读对账。
- **手工编辑边界和旧配置**。OS 锁只协调同协议写者，外部编辑器可能在末次比较和改名之间写入、改名或持有旧 inode，原子替换只保障读到完整版本。手工编辑须停止共享此文件的 Host 并避免并发配置命令。旧配置缺 `agentDefaults` 视为空；仅有框架名的旧配置走首次选择，完整显式地址继续使用。已有代次恢复须从持久记录核对原地址两字段、适配器包版本与锁定来源/完整性、原生版本与安装身份、规范化工作目录、模型及权限模式，并使用原 Session 引用（有持久上下文时）。旧记录缺项仅可从同代可信持久证据无歧义补齐，无法补齐则标记不可恢复，保留原代次及执行证据，等待本机处置。
- **解析**新会话优先使用显式完整地址，其次读该框架保存的默认项，显式地址无效就报错。已锁会话始终用原地址、版本和安装身份。默认地址失效或包卸载时保留该选择并报告，只能显式修复或重新选择。安装新适配器只改变候选列表；升级须由主人显式更新锁并重新探测，同地址获准升级后才供新会话使用。恢复原锁定版本、安装身份及可用性后沿原锁继续；升级、卸载、恢复期间均无静默回退、自动重绑或已许可 run 重跑。[双 Codex 验收](aiclaw-server-v2-verification.md#双-codex-默认路由)。

### 包完整性和有界探测

- 内置 OAR 使用 Host 发布构建的固定依赖锁及发布包清单。社区 npm 包由主人核准 registry、精确版本及该版本发布元数据 `dist.integrity`（或可信包管理器锁文件中的 SRI），Host 将期望 SRI 固定在本机启用锁中。安装时核验实际 tarball 字节的 SRI，缺失或不符即失败。SRI 匹配证明与批准归档一致，发布者及 registry 信任仍由主人决定。
- 从通过校验的归档取得执行器专用安装目录，固定依赖锁并验证依赖归档。安装流程生成覆盖可装载代码、依赖和原生文件的文件摘要清单并随配置锁保存。加载前核对实际可解析入口、依赖版本、路径与清单字节，禁止动态解析到未锁目录；安装、启用、升级及重启后首用均在任何导入前复验。探测和实际执行使用同一验证代次，重启或切换目录时复验；发现已安装文件变更、遗漏或逃逸时拒载。校验仅约束协作安装与检测到的漂移，同 UID 可写进程仍可能在校验后改变文件或状态。
- OAR 和直连的导入、枚举、探测都在独立受管执行单元，Host 为阶段设有限墙钟超时，限制输出。取消或超时先中止探测，按 POSIX 受管进程树或 Windows Job 终止并回收后代，直到确认退出；证据不足标不可用并隔离该单元。导入和探测阶段只允许发现及有界安装检查，零 Session、零模型调用、零 prompt。到期或中止后的返回无效，执行必须经后续 GO。

## 第三方包与 Host 信任边界

- **本机授权**。公开 npm 包与其安装脚本、传递依赖、原生执行进程都属于主人信任的本机代码。显式启用、固定版本及完整性校验约束加载来源；包的维护者和发布链仍可影响代码。普通受管子进程用于生命周期和停止取证，TypeScript 类型用于接口约定。这两项均无法形成沙箱或保护同 UID 文件。同 UID 执行任意代码能够访问该账户有权限访问的文件、凭据、其他实例的数据根、原生模型凭据、其他任务资料和网络，也可能干预本机状态。若业务要求运行不可信包，须另行设计独立 OS 身份或等效隔离、文件/凭据/网络策略并验证；当前方案只支持可信安装。
- **插件待实现**。SDK/IPC 只传当前配置和任务所需的最小内容（绑定的 RunKey、所需工作目录/模型、人设、输入及获准本地材料）。内置 OAR 和直连包从加载、探测到执行均由受管执行器启动，始终以显式环境变量白名单构造环境，按框架验证必需项。Server 凭据不得放入任何阶段的 process.env，也不走适配器 IPC。Host 独占实例 secret、access token、WS 票据、下载授权与上传能力；IPC 不暴露任意 HTTP/文件读取代理。Host 按投递鉴权并校验附件，按 run/代次/attempt 暂存最小只读视图，拒绝非普通文件、越界路径或符号链接，结束后清理。校验事件归属、顺序、类型和大小，对日志、历史、状态和最终结果分别做字段白名单及披露约束，错误不直透原始堆栈或工具参数。业务问答沿现有原请求处理，完全控制准入和停机取证仍属本机配置。
- **泄露处置**。单个 token 暴露该实例的插件权限直至过期或撤销；实例 secret 泄露可持续建立同实例会话并争用当前连接，读取授权 profile/投递附件、接收后续任务及提交该实例受围栏约束的状态和结果。重登录只新增 token，换 WS 代次也不吊销既有 Bearer。主人先停用受影响实例并隔离 Host，从可信设备轮换实例 secret 以撤销旧会话，核对实例/投递/结果日志与已披露材料。按同 UID 实际访问范围评估其他实例与真人凭据并分别撤销，向模型供应商撤销或轮换原生 CLI 登录、API key 或 OAuth 凭据并审计用量。清理并重建可信环境后才重新启用。轮换不能撤回已下载或已披露资料，也不能证明旧本机任务已经停止。[Server 权威边界](aiclaw-server-v2-design.md#第三方-host-的-server-信任边界) · [模拟验收](aiclaw-server-v2-verification.md#信任边界验收)。

## 公共 TypeScript SPI

下列签名是拟发布契约。`probe` 可在 GO 前执行纯发现或有界安装检查，真实 Session、模型请求及原生控制只在 GO 后执行。参数均由 Host 构造，闭包隔离实例；适配器无需 Server 客户端、账本、用户凭据或路由实现。

```ts
export type Address = Readonly<{ adapterId: string; frameworkId: string }>;
export type Capability = "resume" | "textDelta" | "tools" | "questions" | "images";
export type Config = Readonly<{
  address: Address;
  cwd: string;
  model: string;
  permission: "full";
  persona?: string;
}>;
export type Probe =
  | { ok: false; reason: string }
  | { ok: true; nativeVersion: string; installationId: string;
      capabilities: readonly Capability[] };
export type Ready = Extract<Probe, { ok: true }>;
export type RunKey = Readonly<{
  runId: string;
  generation: string;
  attempt: string;
  executionId: string;
}>;
export type Input = Readonly<{
  text: string;
  images: readonly { path: string; mime: "image/png" | "image/jpeg" }[];
}>;
export type Question = Readonly<{
  id: string;
  text: string;
  options?: readonly { value: string; label: string }[];
  multiple: boolean;
  freeText: boolean;
  secret: boolean;
}>;
export type Answer =
  | { kind: "answered"; values: Readonly<Record<string,
      { selected?: readonly string[]; text?: string }>> }
  | { kind: "declined" };
export type PublicEvent = { seq: number } & (
  | { kind: "text_delta"; messageId: string; text: string }
  | { kind: "tool"; callId: string; label: string; phase: "start" | "end" }
  | { kind: "question"; requestId: string; questions: readonly Question[] }
  | { kind: "question_closed"; requestId: string }
);
export type StopEvidence = Readonly<{
  ref: string;
  nativeTurnRef?: string;
}>;
export type End =
  | { kind: "completed"; text: string; evidence: StopEvidence }
  | { kind: "no_reply" | "aborted" | "failed"; evidence: StopEvidence }
  | { kind: "unknown" };
export interface AdapterSession {
  readonly nativeRef?: string;
  readonly capabilities: readonly Capability[];
  run(key: RunKey, input: Input, emit: (event: PublicEvent) => void): Promise<End>;
  answer?(key: RunKey, requestId: string, input: Answer):
    Promise<"written" | "confirmed" | "rejected" | "unknown">;
  cancel(key: RunKey): Promise<"requested" | "not_active" | "unsupported" | "unknown">;
  close(): Promise<void>;
}
export interface HostAdapter {
  readonly spiVersion: 1;
  readonly id: string;
  readonly frameworks: readonly {
    id: string; capabilities: readonly Capability[];
  }[];
  probe(config: Config): Promise<Probe>;
  open(config: Config, probe: Ready,
    target: { kind: "create" } | { kind: "resume"; nativeRef: string }):
    Promise<AdapterSession>;
}
```

`end.evidence` 是适配器声明的当前回合所对应的原生终态证据引用，只存本机，须能关联当前执行身份与原 turn（纯本地同步实现可用执行身份和 attempt 生成）。适配器用独立的受信记录/观测支持核验，Host 仍验证身份和受管工作是否停止。错误、Promise reject、模糊超时返回或记录断流均按未知处理，除非能证明没有启动或已结束。适配器不得隐藏重试模型输入、启动时隐式补发历史、切换框架、接管其他 run 或添加自己的队列。首期两个适配路径均关闭崩溃后活 run 附着；上下文恢复是用 `nativeRef` 在另一已授权 run 打开同代 Session，语义独立。

## 调用顺序和唯一状态机

1. Host 按 [V2 执行许可和持久化](aiclaw-server-v2-design.md#执行许可和持久化) 提交 trigger、ACK、匹配 receipt。事务绑定 `(serverOrigin,aiclawId,roomId)`、`sessionGeneration`、`frameworkSessionRef` 与单槽。读取锁定配置、校准 profile、验证能力与输入；此时 QUEUED。同槽重复投递只对账，第二条消息按忙策略收敛。不同会话按本机配置并行。
2. 准备和提交 GO，授权原受管执行单元一次。可复用原活空闲 Session 时沿该单元的私有 IPC 发本 attempt 一次 GO。每个单元可服务多个**顺序** attempt，各自核验唯一 token，单元只服务绑定的会话代次。首次 `open(create)`；旧单元已证实停止且有旧上下文时 `open(resume)`。记录 opened 和 nativeRef（不可恢复时存空值）后才发 prompt。同版本、同配置的活 Session 复用原引用。新 persona 如需重开，先证旧单元停止，在本次许可内以同一个 nativeRef 恢复并校验变更生效；做不到则拒绝本轮。已有上下文但 resume 被拒或无法证实时失败并保留代次，禁止默默创建空上下文。无 resume 的框架如 echo 只承诺活 Session，跨进程继续原上下文明确不可用。
3. Host 先安装本 attempt 的事件接收器，再调用一次 `run`（RUNNING）。适配器在发原生 prompt 前订阅事件，把本轮身份绑定到底层请求/turn，对回放和重复记录去重后分配从 1 严格递增的本轮 `seq`。Host 用 runId、generation、attempt、执行实例及 seq 拦截重复或过时回调；迟到、外部自发 turn、子代理事件不冒充根 turn。正文增量和工具摘要只按白名单写本机投影（禁止原始参数、输出、思考、路径与密钥）。最终文本从可信已结束根回合归并取得，冻结协议只发送终稿。
4. 能力启用时，结构化业务问题用 `(RunKey, requestId)` 映射本机 interactionId，校验题目、选项和期限，打开时切 WAITING_INPUT。只有仍有资格的原发起人可提交，内部验收用模拟身份入口；条件更新只允许每个 request 的第一次完整有效作答，敏感值只在本次递交所需范围处理，禁止进入历史和日志。持久记录接收状态再向原 Session 原请求递交，`written` 仅表示写出、`confirmed` 要求消费证据。最后一题写出后回 RUNNING；撤回、过期、撤权、停止或旧代结束关闭题卡。发送答复、关闭和取消在同一执行单元按请求串行裁决，发送前重验等待状态和归属。超时可按同一请求 decline，交付不明仅留未知，不自动重发或发第二个 prompt。权限审批触发本机 FULL_ACCESS_REQUIRED 诊断和停机取证。
5. 正常结束或停止后先核对真实终态、同次执行归属以及全部工作已停，再释放槽。Host 将可信终稿按 V2 规范落盘后从 outbox 提交。槽证据与终稿是否已持久/已发布独立；可恢复终稿且停止不可证时仍保槽。终稿已在本地时仅复用出站载荷，换 WS epoch 继续对账。

| Host 本机状态 | 槽、进入和退出条件 |
| --- | --- |
| idle → queued | 已获 receipt 后 CAS 占槽。核验失败且可证未开始时结算；ready 后记 prepared 与 go_committed。 |
| running ↔ waiting_input | GO 后执行，业务问题与原请求映射，收到合格回答或撤回/超时按上文流转。两个状态对冻结协议都只投影 RUNNING。 |
| stopping | 经本机授权关闭题卡并对同一 run 请求 cancel，`requested` 只表示受理。cancel 在 open 期间先禁止后续 prompt；已创建的原单元仍须取证。自然完成和 cancel 竞态按同一原生终态证据裁定。 |
| recovering | GO 提交后崩溃、原生流断开、超时或归属不清时保槽。冻结 V2 的查询可见非终态 UNKNOWN。仅 WS 断开而原 Session 活着时保持本地原状态与同一 run，重连不重开 Session。 |
| settled → idle | 同一 attempt 终态且无遗留工作，或可证明未开始。证实已停却无终稿按 V2 B3 中断结算。写入结算与释放槽为同一事务；过时事件丢弃。 |

停止取证使用同一受管执行单元。活 Session 可继续保留，但只有已验证能区分空闲 Session 与该 run 后代的组合才可在终态后保留它。其余组合须关闭会话并证明该单元及后代停止；若已有可恢复的 nativeRef，下个获许可 run 再恢复上下文。POSIX 校验创建身份、进程组及实际后代，Windows 验证非 breakaway Job 和实际成员；外部 daemon 只有可核对原执行与原 turn 的权威终态，且可证没有后续工作，才可释放槽。abort 受理、Session close/release、超时、主 PID 消失、断线或未落 nativeRef 均不构成停止证明。无法取证保持 recovering 和占槽；本机主人只可按 V2 的 reconcile 约束处置原单元，禁止换适配器、别的版本、会话或 attempt 补跑原输入。

## 历史、媒体与可选能力

- Host 从执行期间的脱敏白名单记录构造现有历史分页，源于统一本地记录而非每家框架的历史 RPC。历史查询不启动 Session；细粒度 item/error schema 按 V2 另签认。框架不可读或无 resume 时仍可查已保存本地记录，缺失记录不伪造。
- Host 按现有投递授权拉取并检验 MIME、长度及 SHA-256 后，只交给支持图片的 Session 本机只读受控路径；路径限制于所属实例和执行单元。文件残片、原 URL、凭据和任意远程路径均不传入。媒体不支持或损坏时在 prompt 前拒绝该媒体触发，不静默丢掉附件后发空 prompt；任意文件及语音无适配器输入契约。
- 无 textDelta/tools 时仍可交可信最终文本；无 questions 时隐藏同轮能力，扩约后也只允许独立新消息由新 delivery 开始，不能将它作为旧 request 的作答。无 resume 时只保证原活 Session，失去上下文后走已授权空闲换代。无原生 cancel 时保留停止中或恢复中，按本机受管单元取证，无法证明则不清槽。所有缺项在本机能力矩阵与验收记录明示。

## OAR 0.147.0 包装

锁定源码 `b928986e7b385fb519a0442b0dcfb3ad5864f950`。Host 只从 `@botiverse/oar` 的公开入口导入。内置包装器以 `defaultRuntimes.require("codex")` 和 `require("opencode")` 映射 `aiclaw.oar/codex` 与 `aiclaw.oar/opencode`，也可用 `createRuntimeRegistry([...defaultRuntimes.list(), ...enabled])` 装入显式启用且唯一的 OAR Runtime。列出已包装且验证通过的框架，不将默认注册表全量当成已认证。直连包不调用此注册表。[包入口与版本](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/package.json) · [根导出](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/index.ts) · [注册表](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/registry.ts)。

| SPI 调用 | OAR 包装映射及门槛 |
| --- | --- |
| probe / open | 读取 `Runtime.installation(options?)`，选定固定的 `AvailableInstallation`，交叉验证 `sessionCapabilities(installation)`、拒绝项与本机配置；进程型包装使用 `Runtime.withPlacement("isolated")`，再调用 `runtime.session(installation, { cwd, model, ...(已验证的人设选项), ...(resume 时传入 { resume: nativeRef }) })`。以 `Session.id` 持久 nativeRef，核对实际 placement、`capabilities.images` 与可选成员。首期只启用可隔离及可取证的 placement，通用能力声明不证明完全控制、resume、进程停止或 persona 生效。用适用的 `systemPrompt` 或 `appendSystemPrompt` 映射人设，只有验证即时生效时才准入该配置，特别是 resume 时。固定源码的 Codex 声明修改 `systemPrompt` 立即生效，修改 `appendSystemPrompt` 要等压缩，不能以接受选项当成已即时应用。Codex 需核验审批与沙箱最终配置，OpenCode 需验证具体版本的启动配置与权限行为；禁用未验证组合。 |
| run / events | 先订阅 `Session.events`（必要时以 `rawEvents` / `records()` 查证原始请求归属），再调用一次 `Session.prompt(text, { images })`，只传经验证支持的 `InputOptions.images` 路径与 mediaType。按根 turn 将 `text_delta`、`tool_call_started/ended` 投影，匹配 `turn_ended` 后归并终稿；prompt accepted 只是输入受理。OAR 的 queue、steer、deliver 不参与 V2 投递。 |
| Codex 业务问题 | 安装版本未拒绝 `userQuestions` 时可按已验证的配置传 `userQuestions: "host"`，打开后须实际暴露 `Session.answerQuestion` 才确认能力。用 `appRequestKind`、`userQuestionOf` 传入原始 request 的类型和 body 解析，把选项值映射到 OAR 要求的 label。原 Session `answerQuestion(requestId, UserQuestionAnswer)` 返回 answered 只记 written，同轮消费需另取证。 |
| OpenCode 业务问题 | 固定源码明确拒绝原生 host userQuestions。即使安装版本宣告 MCP transport，仍须另证每 Session 注入、发现、调用、保持等待、原调用返回与同轮续行，才可在本机启用通用工具问答；默认关闭。 |
| cancel / close | `Session.abort()` accepted 只表示中断已送达；同根 turn 的 aborted 及后代停止才可映射 CANCELLED。正常完成或取消须检查遗留工作，`Session.dispose()` 只释放控制/资源，不能单独证明停止。当前映射禁用活 run 重接；resume 新开记录流。 |

[Runtime 声明](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/contracts/runtime.ts) · [Session 与停止语义](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/contracts/session.ts) · [SessionOptions](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/contracts/session-options.ts) · [业务问题类型](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/contracts/user-questions.ts) · [Codex](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/runtimes/codex/index.ts) · [OpenCode 能力矩阵](https://github.com/botiverse/oar/blob/b928986e7b385fb519a0442b0dcfb3ad5864f950/packages/oar/src/runtimes/opencode/options.ts)。

接入示例见 [适配器作者最小接入](aiclaw-host-adapter-quickstart.md)，双路径契约见 [V2 验收规格](aiclaw-server-v2-verification.md#双适配器共用契约)。
