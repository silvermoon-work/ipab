# 核心技术规格：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> Idea ID：`20261214132658cf`（alias：`graceful-shutdown-negotiation`）
> 本文件与 [Supplemental.md](./Supplemental.md) 配套，逐条回应
> `research-scope/Spec.md` 中标记为
> `[x]`（用户关注）的 6 项核心设计问题，并给出精确的类型契约、线协议、状态机与仓内改造清单。

---

## 架构总览：反转依赖方向（OS ↔ App 生命周期模型）

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ 控制面（App 业务无关 / OS 角色）                                            │
│  System Console UI  /  CLI `session close`  /  MCP `session_close`        │
│  Browser Host `/close`  /  Idle Timer  /  Embed Cleanup  /  Daemon Stop   │
│                                  │                                         │
│                                  ▼  统一生命周期原语：                      │
│                    SessionRegistry.requestGracefulShutdown()               │
│                    SessionRegistry.killSession()  (仅显式 Force Kill)      │
│                                  │                                         │
└──────────────────────────────────┼─────────────────────────────────────────┘
                                   │ Layer 0 进程 IPC 控制帧（ABI v1 增量能力）
                                   │   Host → App: lifecycle.shutdown.request
                                   │   Host → App: lifecycle.shutdown.cancel
                                   │   App → Host: lifecycle.shutdown.response
                                   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 应用面（App 自主决策收尾 / SDK 默认实现）                                   │
│  @ipab/app-sdk     : context.onShutdownRequest(handler)                   │
│  @ipab/mcp-apps-sdk: startMcpApp() 自动接线（默认排空关闭 + 可选 hook）    │
│  @ipab/open-sdk    : runEditor/runViewer 自动接线（干净关闭 / 脏态 Hot Exit│
│                      本机草稿暂存 / 暂存不可用或失败时拒绝退出）            │
│  @ipab/web-app-sdk : runWebApp() 自动接线（HTTP 排空关闭 + 可选 hook）     │
│  存量未注册 App     : child.js 立即回传 decision:"unhandled" → 安全兼容降级│
└────────────────────────────────────────────────────────────────────────────┘
```

核心不变量（Invariants）：

1. **控制面零业务耦合**：Daemon 关闭控制路径与 System Console 不再读取或分支判断
   `mode === "open"`、`readOnly`、`dirty`、`hasSaveTool`、`hasFinishTool`，不再在 Console 暴露或代调
   `save` / `finish` / `discard`。
2. **绝不静默升级为 Force
   Kill**：无论 App 拒绝、协商响应超时、进程退出超时还是存量 App 降级未退出，Host 均不得静默调用
   `SIGKILL` / `taskkill`。Force Kill 仅由用户/调用方显式触发。
3. **数据安全与 `outputCid` 边界**：Open App 协商退出绝不自动触发
   `session.save()`、绝不写回远端 Swarm
   Target、绝不自动发布、绝不把未确认脏编辑泄漏为 `outputCid`（`outputCid`
   严格等于最近确认的 `confirmedCid` 或初始 `inputCid`）。

---

## 用户关注的问题（调研结果与设计结论）

### 问题 1：Layer 0 协议边界与传输载体

> 调研问题：Host ↔
> App 的统一「预先退出通知 / 协商退出」协议应落在哪一层（`@ipab/app-sdk`
> 进程 IPC / `IpabAppContext` 原语、`KernelChannel`
> 控制帧或 MCP 协议层），其请求、响应、拒绝原因与超时契约应如何定义？

#### 1.1 层级选型对比与结论

| 候选方案                                                                        | 是否覆盖无 MCP 的 `exec`/Web/原生 App                                  | 是否由 Host 主动推送    | 跨平台（含 Windows）可靠性                                        | 结论                                                                                           |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **方案 A：MCP 协议层（调用 `close` / `session_suspend` 等）**                   | 否（仅 MCP App）                                                       | 是（需已有 MCP 连接）   | 依赖 MCP Server 状态                                              | **否定**：再次将 OS 生命周期绑定到业务 MCP 工具名，无法覆盖非 MCP App                          |
| **方案 B：独立 `KernelChannel`（如 `ipab.lifecycle`）**                         | 需 App 主动 `openChannel`                                              | 否（App 先发起建连）    | 高                                                                | **否定**：若 App 未主动打开该通道，Host 无法下发通知，且 CLI 模式多一层 HTTP 流                |
| **方案 C：Layer 0 `@ipab/app-sdk` 进程 IPC 控制帧 + `IpabAppContext` 扩展原语** | **是（所有经 `dist/child.js` 启动的受管 Node App 均有专用 IPC 通道）** | **是（Host 直接下发）** | **高（Windows Named Pipe / POSIX Unix Socketpair 原生双向消息）** | **采纳**：天然覆盖全部 App 类型，与既有 `channel.message` / `channel.close` 控制帧架构完全一致 |

**结论**：协议落在 **Layer 0 `@ipab/app-sdk` 进程 IPC 通道**，以 **ABI
v1 增量能力 `"shutdown-negotiation"`** 暴露（保持 `IPAB_ABI_VERSION = 1`
不升大版本，100% 向后兼容存量 ABI 1 与 ABI 0 App）。

#### 1.2 `@ipab/app-sdk` 公开类型与 API（`packages/app-sdk/src/types.ts` & `index.ts`）

遵循既有 `IpabOpenSessionExtension` / `IpabRawBlockExtension` +
`has*Extension()` 扩展模式：

```ts
export const IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY =
  "shutdown-negotiation" as const;

export const IPAB_SHUTDOWN_REASON_MAX_CHARS = 1024;
export const IPAB_SHUTDOWN_CODE_MAX_CHARS = 64;

export type ShutdownRequestReason =
  | "user_close"
  | "idle_timeout"
  | "daemon_shutdown"
  | "embed_parent_cleanup"
  | "host_cancel";

export interface ShutdownRequest {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  /** Host 承诺等待 App 作出协商决策的响应宽限期（毫秒）。 */
  readonly graceMs: number;
  /** Host 发起请求的时间戳（ISO-8601）。 */
  readonly requestedAt: string;
  /** 当 graceMs 到期或 Host 取消等待时触发中止；App 应在长耗时收尾中监听此信号。 */
  readonly signal: AbortSignal;
}

export type ShutdownDecision =
  | {
      readonly accepted: true;
      /** 可选的人类可读收尾摘要（如「已将未保存修改暂存至本机草稿并安全退出」）。 */
      readonly reason?: string;
      /** 可选结构化结果码（如 "CLEAN_CLOSE" | "DRAFT_SUSPENDED"）。 */
      readonly code?: string;
      /**
       * 可选的二阶段提交/拆卸回调。仅当所有已注册处理器均在 Phase A 返回接受
       * 且 `request.signal` 未中止时，由运行时按 LIFO 顺序依次执行；
       * 若任一处理器在 Phase A 拒绝或抛错，零个 `finalize()` 会被调用。
       */
      readonly finalize?: () => Promise<void> | void;
    }
  | {
      readonly accepted: false;
      /** 必填的人类可读拒绝原因，将直接向 Console / CLI / Agent 诚实展示。 */
      readonly reason: string;
      /** 可选结构化拒绝码（如 "UNSAVED_CHANGES" | "DRAFT_SAVE_FAILED" | "BUSY" | "USER_INTERACTION_REQUIRED"）。 */
      readonly code?: string;
    };

export type ShutdownRequestHandler = (
  request: ShutdownRequest,
) => Promise<ShutdownDecision | void> | ShutdownDecision | void;

export interface IpabShutdownNegotiationExtension {
  /**
   * 注册协商退出处理器，返回幂等注销函数。
   * 多处理器按严格二阶段（Phase A 否决检查 → Phase B 不可逆拆卸 `finalize`）
   * 均以后进先出（LIFO）顺序串行执行，杜绝「前置处理器已拆卸资源、后置处理器拒绝退出」的半毁状态。
   */
  onShutdownRequest(handler: ShutdownRequestHandler): () => void;
}
```

并在 `packages/app-sdk/src/index.ts` 导出能力探测与安全注册助手：

```ts
export function hasShutdownNegotiation(
  context: IpabAppContext,
): context is IpabAppContext & IpabShutdownNegotiationExtension;

/** 若当前运行时支持 shutdown-negotiation 则注册并返回注销函数，否则返回空操作注销函数。 */
export function registerShutdownHandler(
  context: IpabAppContext,
  handler: ShutdownRequestHandler,
): () => void;
```

#### 1.3 IPC 控制帧线协议（`packages/app-sdk/src/protocol.ts`）

复用与 `ChannelMessageFrame` / `ChannelCloseFrame` 相同的 `version: 1` + `kind`
判别式结构，并扩展 `handshake` 增量探测：

| 帧类型                        | 方向         | 字段定义                                                                                                                                                    | 校验与边界约束                                                                 |
| ----------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `handshake`（增量字段）       | Child → Host | `{ clientAbiVersion: 1, clientCapabilities?: ["shutdown-negotiation"] }`                                                                                    | 可选字段；旧 Host 忽略，新 Host 据此确认子进程运行在支持协商帧的 `child.js` 中 |
| `handshake` Reply（增量能力） | Host → Child | `capabilities` 数组包含 `"shutdown-negotiation"`                                                                                                            | ABI 0 / 旧 Host 不含该字符串，`hasShutdownNegotiation()` 返回 `false`          |
| `ShutdownRequestFrame`        | Host → Child | `{ version: 1, kind: "lifecycle.shutdown.request", requestId: string, reason: ShutdownRequestReason, graceMs: number, requestedAt: string }`                | `requestId` 长度 1..128；`graceMs` 为正安全整数（500..30_000）                 |
| `ShutdownCancelFrame`         | Host → Child | `{ version: 1, kind: "lifecycle.shutdown.cancel", requestId: string }`                                                                                      | Phase 1 超时或 Force Kill 抢占时由 Host 发送，中止对应 `requestId` 的 `signal` |
| `ShutdownResponseFrame`       | Child → Host | `{ version: 1, kind: "lifecycle.shutdown.response", requestId: string, decision: "accepted" \| "rejected" \| "unhandled", reason?: string, code?: string }` | `reason` 截断至 ≤ 1024 字符；`code` 截断至 ≤ 64 字符（仅 `[A-Za-z0-9._-]`）    |

```ts
export interface ShutdownRequestFrame {
  readonly version: 1;
  readonly kind: "lifecycle.shutdown.request";
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt: string;
}

export interface ShutdownCancelFrame {
  readonly version: 1;
  readonly kind: "lifecycle.shutdown.cancel";
  readonly requestId: string;
}

export interface ShutdownResponseFrame {
  readonly version: 1;
  readonly kind: "lifecycle.shutdown.response";
  readonly requestId: string;
  readonly decision: "accepted" | "rejected" | "unhandled";
  readonly reason?: string;
  readonly code?: string;
}

export function isShutdownRequestFrame(
  value: unknown,
): value is ShutdownRequestFrame;
export function isShutdownCancelFrame(
  value: unknown,
): value is ShutdownCancelFrame;
export function isShutdownResponseFrame(
  value: unknown,
): value is ShutdownResponseFrame;
```

#### 1.4 子进程运行时与全量 Host IPC 分发器语义

##### 子进程侧（`apps/cli/src/context.ts`）

1. **未注册处理器时的零延迟探测**：因为所有受管 App（包括旧版第三方 Bundle）均由当前宿主自带的
   `apps/cli/dist/child.js` 拉起，当 `context.ts` 收到 `ShutdownRequestFrame` 且
   `shutdownHandlers.size === 0` 时，**立即（< 1ms）**回发
   `{ version: 1, kind: "lifecycle.shutdown.response", requestId, decision: "unhandled" }`，避免 Host 无谓空等 5 秒响应超时。
2. **严格二阶段 LIFO 协商（防多处理器「半毁后拒绝」）**：
   - 将当前已注册处理器拷贝为逆序快照 `[...shutdownHandlers].reverse()`。
   - **Phase A（Veto /
     Prepare，LIFO）**：逐个调用处理器，要求处理器在此阶段仅做拒绝判定与轻量准备，不执行不可逆资源拆卸，而是把实际拆卸/落盘逻辑放入返回对象的
     `finalize` 回调中。返回 `void`/`undefined` 视为
     `{ accepted: true }`。若任一处理器返回 `{ accepted: false, reason, code }`
     或抛出同步/异步异常（归为 `code: "HANDLER_ERROR"`），**立即短路并跳过全部
     `finalize()`**，回发 `decision: "rejected"`，所有资源（MCP
     Server、通道、文档状态）100% 保持原样。
   - **Phase B（Commit / Teardown，LIFO）**：仅当全部处理器均接受且
     `!request.signal.aborted` 时，按收集到的顺序依次执行各
     `finalize()`（每次执行前复检
     `request.signal.aborted`，若已中止则停止后续提交）。若任一 `finalize()`
     抛错（例如 `open-sdk` 草稿暂存失败），捕获并返回
     `{ decision: "rejected", code: "FINALIZE_FAILED", reason: truncate(errMsg) }`；若全部成功，回发
     `{ decision: "accepted", reason, code }`（优先采用最后一个提供了
     `reason`/`code` 的处理器元数据）。
   - 各内置 SDK 与手动建连内置 App（`@ipab/open-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/web-app-sdk`、`system-console`、`swarm-explorer`）均把不可逆拆卸放入
     `finalize()` 中。
3. **超时取消与栅栏（`lifecycle.shutdown.cancel`）**：
   - 每个进行中的协商维护 `activeShutdown = { requestId, controller }`，绑定
     `AbortSignal.any([controller.signal, AbortSignal.timeout(graceMs)])` 作为
     `request.signal`。
   - 收到匹配当前 `requestId` 的 `ShutdownCancelFrame` 时，立即调用
     `controller.abort(new IpabAbiError("OPERATION_ABORTED", "Host cancelled shutdown request."))`，中止
     `request.signal` 并抑制后续迟到的 `ShutdownResponseFrame` 发送。
   - 所有 SDK 处理器（`open-sdk`、`mcp-apps-sdk`、`web-app-sdk`）必须在提交不可逆拆卸（`submitBundleResult`、`server.close()`、`drain()`）前检查
     `request.signal.aborted`；若已中止则干净回滚、保持进程运行。
4. **IPC 引用计数保护（`activeShutdownCount`）**：
   - 在 `apps/cli/src/context.ts` 中新增 `activeShutdownCount` 计数器，并将
     `maybeUnrefPort()` 条件明确扩展为：
     `pending.size === 0 && activeChannels.size === 0 && activeShutdownCount === 0`。
   - 收到 `ShutdownRequestFrame` 时立即
     `activeShutdownCount += 1; refPort();`；**仅在
     `port.send(responseFrame, callback)` 的刷盘回调中**（或在 `close()`
     IPC 断连清理时）执行
     `activeShutdownCount = Math.max(0, activeShutdownCount - 1); maybeUnrefPort();`。由此确保即使
     `finalize()` 已触发主事件循环收尾，Node 进程也绝不会在
     `ShutdownResponseFrame` 写入 OS 管道前提前退出。
   - 若同一 `requestId` 重复到达则忽略；若已有另一协商在进行中，后到的新
     `requestId` 直接回发
     `{ decision: "rejected", code: "SHUTDOWN_IN_PROGRESS", reason: "Another shutdown request is already in progress." }`。

##### Host 侧三大 IPC 分发器全覆盖

Host 侧存在 **3 处独立的子进程 IPC 消息分发器**，均须在通用
`requestFrame(frame)` 校验**之前**识别
`isShutdownResponseFrame(frame)`，并在处理 `handshake` 时解析可选
`clientCapabilities`：

1. **`apps/cli/src/ipc.ts`（`ContextServer.receive`）**：Daemon 默认进程内受管 App 及
   `runtime.ts` 执行路径；新增
   `requestShutdown(frame, options)`、`cancelShutdown(requestId)` 与
   `childSupportsShutdownFrames` 标记。
2. **`apps/cli/src/cli-daemon.ts`（`runPreparedApp` 的
   `onMessage`）**：CLI-origin 受管 App 的直接父进程 IPC 分发器；负责拦截
   `ShutdownResponseFrame` 并经心跳 `shutdownAck` 回传 Daemon，同时转发
   `ShutdownCancelFrame`。
3. **`apps/cli/src/daemon-session-registry.ts`（`startInProcessManagedApp` 降级
   `onMessage`）**：当 `runHost.attachContextServer` 未提供（例如测试/Mock
   Host）时的直连 IPC 分发器，保持与 `ContextServer` 完全一致的帧路由与
   `requestShutdown` / `cancelShutdown` 能力。

---

### 问题 2：协商退出状态机与四态结果映射

> 调研问题：Host 侧如何精确定义并区分「已优雅退出」「App 拒绝/暂不可安全退出（附 App 原因）」「等待退出超时（不静默强杀）」「进程异常退出」四种结果，并与
> `SessionRegistry` 现有状态及 `controlVersion` 协同？

#### 2.1 四态结果契约（Host 权威模型）

在 `apps/cli/src/daemon-session-registry.ts` 中定义统一四态结果，并透传至
`VerifiedSessionCloseResult`、`SessionCloseResult` 与 `CloseOperationRecord`：

```ts
export type ShutdownNegotiationOutcome =
  "exited_gracefully" | "rejected" | "timed_out" | "exited_abnormally";

export interface ShutdownNegotiationDetail {
  readonly outcome: ShutdownNegotiationOutcome;
  readonly decision: "accepted" | "rejected" | "unhandled" | "no_response";
  /** App 返回的拒绝原因或优雅退出摘要（如草稿已暂存提示）。 */
  readonly appReason: string | null;
  /** App 返回的结构化结果/拒绝码（如 "DRAFT_SUSPENDED"、"UNSAVED_CHANGES"）。 */
  readonly appCode: string | null;
  /** 仅当 outcome === "timed_out" 时非空，明确区分卡在哪个阶段。 */
  readonly timeoutPhase: "negotiation_response" | "process_exit" | null;
  /** 是否走了未注册处理器时的存量兼容降级路径。 */
  readonly usedLegacyFallback: boolean;
  /** 进程已退出时观测到的底层退出码与信号。 */
  readonly exitCode: number | null;
  readonly signal: string | null;
}
```

#### 2.2 协商退出状态机（Host 侧）

```text
                    [active / detached]   (若 status==="starting" 先等待就绪，超时则返回 rejected:APP_STARTING)
                                  │
                     requestGracefulShutdown()
                  (置 status="closing"，不提前断开通道/Embed)
                                  ▼
                       ┌──────────────────────┐
                       │ 发送 ShutdownRequest │
                       │  等待 Response / Exit │  (上限: negotiationTimeoutMs = 5000ms)
                       └──────────┬───────────┘
         ┌────────────────────────┼────────────────────────┬─────────────────────────┐
         │                        │                        │                         │
   decision:"rejected"     响应超时(无回复)          decision:"unhandled"       decision:"accepted"
         │                        │                        │                         │
         ▼                        ▼                        ▼                         ▼
   恢复 active/detached     发送 ShutdownCancel     分流安全降级：              撤销子 Embed 视图
   保留通道与 Embed 完好    恢复 active/detached    - 已激活 open-session →     分离父 Embed 引用
         │                  绝不 Force Kill           直接 rejected(防丢编辑)   等待 managedApp.exited
         ▼                  (若子进程随后晚退，     - 无 open-session+有MCP →    (上限: exitGraceMs=3000ms)
   outcome:"rejected"       由 settledExit 原子接管)  关闭 ipab.mcp 等待退出         │
                                  │                 - 无 MCP 通道 → 诚实             │
                                  ▼                   timed_out(绝不发 SIGTERM/KILL) │
                            outcome:"timed_out"            │                         │
                            (negotiation_response)         └───────────┬─────────────┘
                                                                       │
                                                     ┌─────────────────┼─────────────────┐
                                                     │                 │                 │
                                              exit(code=0,      退出超时(仍存活)   exit(code≠0 或 signal)
                                              !signal,!cancel)        │                 │
                                                     │                ▼                 ▼
                                                     ▼         绝不 Force Kill     status="crashed"
                                              status="finished" 清空 closingPromise 或 "interrupted"
                                              提交 exit.outputCid + 同步检查        (保留 exitCode/signal)
                                                     │          settledExit 原子交接    │
                                                     ▼          (通道已断保留 closing)   ▼
                                           outcome:"exited_gracefully"  │         outcome:"exited_abnormally"
                                                                        ▼
                                                                 outcome:"timed_out"
                                                                 (process_exit)
```

#### 2.3 关键代码隐患修正（本次调研实证发现）

1. **禁止在协商接受前提前撤销 Embed 与关闭下游通道**：现有
   `daemon-session-registry.ts`（`closeSession` 第 5185 行与
   `closeSessionVerified` 第 5700 行）在调用下游前就执行了
   `embedManager.revokeAllForChild` 与
   `detachAllForParent`。若 App 拒绝退出，会话虽存活但实时视图已被破坏。**新设计强制在收到
   `decision: "accepted"`（或确认进入安全通道降级）之后才撤销/分离 Embed 与关闭客户端**。
2. **原子化「晚到退出」交接，杜绝 `closing` 态竞态卡死**：现有
   `launchDaemonSession`（`daemon-session-registry.ts` 第 3951 行）中
   `managedApp.exited.then(...)` 仅处理 `active / detached / disconnected` 以及
   `reason.code === "daemon_shutdown"` 时的 `closing`。为消除竞态窗口，在
   `InternalSession` 上记录 `settledExit?: ManagedDaemonAppExit`（在
   `managedApp.exited` resolve 的瞬间同步写入），并提供幂等的
   `applyManagedAppExit(session, exit)` 统一终态器：
   - 当 `managedApp.exited` 到达时：先写入 `session.settledExit = exit`；若
     `session.closingPromise === undefined`，立即调用
     `applyManagedAppExit(session, exit)`。
   - 当 `close` 协程因 `process_exit`（或
     `negotiation_response`）超时退出时：**原子执行**
     `session.closingPromise = undefined; if (session.settledExit) this.applyManagedAppExit(session, session.settledExit);`。由此即使进程恰好在超时判断与清空
     `closingPromise` 的微秒窗口内退出，也会同步完成终态迁移，绝不会永久卡死在
     `closing`。
   - 同时对 `negotiation_response` 超时保持诚实：Host 虽发送
     `ShutdownCancelFrame`
     尽力中止子进程中的协商，但若子进程事件循环被阻塞而事后仍退出，该晚到退出同样经
     `settledExit` 原子迁移为 `finished` / `crashed` /
     `interrupted`，不会谎称进程绝不会再退出。
3. **移除 `startInProcessManagedApp` 的隐式 `SIGKILL` 升级与诚实化
   `killSession()` 核验**：现有 `terminateChild`（`daemon-session-registry.ts`
   第 1554 行）会在 `graceMs` 后自动 `child.kill("SIGKILL")`。新设计为
   `ManagedDaemonApp` 增加独立的
   `requestShutdown(frame)`、`cancelShutdown(requestId)` 与
   `fallbackCloseChannel()` 方法，**彻底移除协商路径上的 `SIGKILL`
   定时器**；只有 `managedApp.kill()`（对应显式 Force Kill）才调用
   `killProcessTree`。且 `killSession()` 在调用 `killProcessTree` 后必须复核
   `isProcessAlive(pid)` 与实际退出结果，若进程仍存活则如实上报
   `status: "uncertain"`, `processExited: false`，绝不伪造 `signal: "SIGKILL"` +
   `processExited: true`。

#### 2.4 四态与 `SessionRegistry` / `CloseOperationRecord` / `controlVersion` 精确映射

| 四态结果         | `negotiation.outcome` | `CloseOperationRecord.status` | `processExited` | `SessionStatus` 最终态                                                                                       | `SessionStatusReason.code`                                                        | 后续允许的 Console 操作                                        |
| ---------------- | --------------------- | ----------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **已优雅退出**   | `"exited_gracefully"` | `"completed"`                 | `true`          | `"finished"`                                                                                                 | `"completed"` / `"idle_timeout"` / `"daemon_shutdown"` / `"embed_parent_cleanup"` | `remove`、`remove-with-output`（视 outputGuard）               |
| **App 拒绝退出** | `"rejected"`          | `"rejected"`                  | `false`         | 恢复 `"active"`（有客户端）或 `"detached"`（无客户端）                                                       | 保持原态（清空本次关闭 reason）                                                   | `close`（重试）、`kill`（显式强杀）                            |
| **等待退出超时** | `"timed_out"`         | `"timed_out"`                 | `false`         | `negotiation_response` 超时：恢复 `"active"` / `"detached"`；`process_exit` 超时且通道已断：保留 `"closing"` | 响应超时回滚；退出超时保留 `"completed"` 并记录超时诊断                           | 响应超时：`close`（重试）+ `kill`；退出超时：`kill` + 刷新核验 |
| **进程异常退出** | `"exited_abnormally"` | `"failed"`                    | `true`          | `"crashed"`（非零退出/异常）或 `"interrupted"`（外部中断信号）                                               | `"app_exit_nonzero"` / `"app_error"` / `"external_interrupt"`                     | `cleanup`（若死进程）、`remove`、`remove-with-output`          |

**与 `controlVersion` 的协同**：

- `computeControlVersion` 仅对 **OS 级控制不变量**
  做哈希：`targetKind`、`sessionId`、`runId`、`origin`、`status`、`pid`、`processAlive`、`outputCid`、`outputPath`、`localOutputActualCid`、`retentionState`。
- **移出
  `dirty`、`hasPendingDraft`、`pendingDraftCid`、`revision`、`outcomeStatus`**：
  1. 彻底切断 Console 控制面对 Open App 业务脏态的依赖；
  2. 避免用户在确认关闭弹窗期间因 App 后台上报一次无害的 revision/metadata 导致无谓的
     `CONSOLE_STALE_TARGET` 失败；
  3. 仍然严格拦截真实的并发状态漂移（如目标已变为 `closing` / `finished` /
     `crashed`、PID 变动、或 `remove-with-output` 的本地输出 CID 变动）。

---

### 问题 3：`@ipab/open-sdk` Open App 的默认协商退出策略

> 调研问题：`@ipab/open-sdk` Open App 的默认协商退出策略：可编辑 Open
> App 收到协商退出通知时，在干净态与脏态（`dirty === true`）下如何自主完成安全收尾（如本机草稿暂存 Hot
> Exit 后退出或拒绝并提示用户在 App 内处理），并确保最终 `outputCid`
> 严格等于最近确认的 `confirmedCid`（或 `inputCid`）且绝不隐式写回或自动发布？

#### 3.1 决策矩阵（严格互斥，`packages/open-sdk/src/run.ts` & `session.ts`）

`runOpenLifecycle` 在 `createOpenSession` 完成且打开 `ipab.mcp` 后通过
`registerShutdownHandler(hostContext, ...)` 注册统一处理器（并在 `finally`
中注销）。所有状态判定在 `OpenSession.negotiateShutdown()` 内部沿 `enqueue()`
串行队列原子执行（参见 §3.2）。

| 优先级与互斥条件                                                                                                   | `request.reason`                                                                        | 默认执行路径（在 `finalize()` 内原子提交）                                                                                                                                    | `outputCid` 提交值                                   | 返回给 Host 的 `ShutdownDecision`                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 自定义 `options.onShutdownRequest` 返回拒绝**                                                                 | 任意                                                                                    | Phase A 短路拒绝，不进入 `finalize()`，不调用 `negotiateShutdown()`                                                                                                           | 无（会话继续运行）                                   | 原样返回 `{ accepted: false, reason, code }`                                                                                                                     |
| **2. 只读 Viewer（`mode === "viewer"` 或 `session.readOnly`）**                                                    | 任意                                                                                    | `finalize()` 调用 `session.negotiateShutdown({ signal })` → 提交原始 `inputCid`                                                                                               | 原始 `inputCid`                                      | `{ accepted: true, code: "CLEAN_CLOSE" }`                                                                                                                        |
| **3. 可编辑 Editor，且排队后为干净态（`!isDirty()`）**                                                             | 任意（`user_close` / `idle_timeout` / `daemon_shutdown` / `embed_parent_cleanup` 一致） | `finalize()` 调用 `session.negotiateShutdown({ signal })` → 提交 `confirmedCid`；**严格保留任何尚未处理的 `pendingDraft`（绝不在协商退出时静默 `clearOpenDraft`）**           | 最近确认的 `confirmedCid`（未保存过则为 `inputCid`） | `{ accepted: true, code: "CLEAN_CLOSE" }`                                                                                                                        |
| **4. 可编辑 Editor，排队后为脏态（`isDirty() === true`），且 `storage.saveOpenDraft && codec.save` 可用**          | 任意                                                                                    | `finalize()` 调用 `session.negotiateShutdown({ signal })` → 校验 `!signal.aborted` → 派生 `draftCid` → `saveOpenDraft` 落盘 → 校验 `!signal.aborted` → `submit(confirmedCid)` | **严格为 `confirmedCid`（绝不为 `draftCid`）**       | 成功：`{ accepted: true, code: "DRAFT_SUSPENDED", reason: "存在未保存编辑，已暂存至本机恢复草稿并安全退出（未修改远端内容或确认输出）。" }`                      |
| **5. 可编辑 Editor，排队后为脏态（`isDirty() === true`），但 `storage.saveOpenDraft` 或 `codec.save` 不可用**      | 任意                                                                                    | **不调用 `submit()`，保持 `"open"` 并直接拒绝**                                                                                                                               | 无（会话保持 `"open"`）                              | `{ accepted: false, code: "UNSAVED_CHANGES", reason: "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。" }`               |
| **6. 可编辑 Editor，排队后为脏态（`isDirty() === true`），`negotiateShutdown()` 派生/暂存失败或 `signal.aborted`** | 任意                                                                                    | `session.ts` 自动回滚 `status` 至 `"open"`（清除 `closing`），捕获错误并拒绝                                                                                                  | 无（会话保持 `"open"`）                              | `{ accepted: false, code: "DRAFT_SAVE_FAILED", reason: "存在未保存修改且本机草稿暂存失败（<错误摘要>），已取消关闭以防数据丢失；请回到应用内手动保存或处理。" }` |

#### 3.2 关键实现细节、串行原子性与陷阱规避

1. **在 `OpenSession` 内部提供队列原子的 `negotiateShutdown()`（消除与并发
   `apply` / `save` 的竞态）**：
   - 在 `packages/open-sdk/src/session.ts` 上新增原子方法：
     ```ts
     export type OpenSessionShutdownResult =
       | {
           readonly status: "closed";
           readonly bundleCid: string;
           readonly revision: number;
           readonly draftSuspended: boolean;
         }
       | {
           readonly status: "rejected";
           readonly code: "UNSAVED_CHANGES" | "DRAFT_SAVE_FAILED" | "ABORTED";
           readonly reason: string;
         };

     negotiateShutdown(
       options?: OpenOperationOptions,
     ): Promise<OpenSessionShutdownResult>;
     ```
   - `negotiateShutdown()` **不**在队列外读取 `session.dirty`（消除与
     `session.ts` 第 677 行排队中的 `apply()`/`save()`
     之间的 TOCTOU 竞态），而是直接进入 `enqueue(async () => { ... })`：
     1. 排队轮到后先检查 `sig.throwIfAborted()`（若 Host 已发
        `ShutdownCancelFrame` 则立即返回
        `{ status: "rejected", code: "ABORTED", ... }`，绝不退出）。
     2. 在已线性化的最新状态上判定 `isDirty()`：
        - 若 `!isDirty()`（或 `readOnly`）：**不调用
          `clearOpenDraft()`**（保留任何尚未恢复/放弃的既有
          `pendingDraft`，仅用户显式 `save` 或 `discard_draft`
          时才清理草稿），校验 `!sig.aborted` 后调用
          `options.storage.submit(confirmedCid, { signal: sig })` 并
          `complete(...)`。
        - 若 `isDirty()`：先校验
          `Boolean(codec.save && options.storage.saveOpenDraft)`；缺失则不置终态直接返回
          `{ status: "rejected", code: "UNSAVED_CHANGES", ... }`。若可用则
          `deriveCurrentBundle` → `saveOpenDraft` → 复检 `!sig.aborted` →
          `submit(confirmedCid)` → `complete(...)`；任一步骤失败（含宿主因
          `draftTarget === null` 抛出 `OPERATION_FAILED`）均回滚
          `status = "open"` 并返回
          `{ status: "rejected", code: "DRAFT_SAVE_FAILED", ... }`。
   - 若用户刚在 App 内点击 `save()`
     的同时 Console 发起关闭：`negotiateShutdown()` 严格排在 `save()`
     之后执行。`save()` 成功时 `isDirty()` 已为 `false`，直接提交新
     `confirmedCid`；`save()` 遇 CAS 冲突时 `isDirty()` 仍为
     `true`，自动暂存冲突本地草稿并提交旧 `confirmedCid`，绝不覆盖远端 Target。
2. **规避宿主误删刚暂存的草稿（重要发现）**：
   - 现有 `daemon-session-registry.ts`（第 5365–5373 行）在 `closeSession`
     收尾阶段写死了
     `if (!suspendDirtyDraft && session.runId && this.runHost?.clearOpenDraftForRun) await clearOpenDraftForRun(...)`。若 Host 在协商退出后盲目清草稿，会直接删毁 App 刚保存的恢复草稿或未处理的旧草稿。
   - **修复方案**：彻底移除 `SessionRegistry.closeSession()` 中的盲目
     `clearOpenDraftForRun` 调用。草稿的保存与清理权**完全归属
     `@ipab/open-sdk`**（且协商退出绝不隐式删除未决 `pendingDraft`）。
3. **二阶段 `finalize()` 与 `active.closed` / `ShutdownResponseFrame`
   严格退场顺序**：
   - `runOpenLifecycle` 注册的 `onShutdownRequest` 处理器在 Phase A 仅运行可选的
     `options.onShutdownRequest` 否决检查；若通过，返回一个 `finalize`
     回调，在 Phase B 中执行
     `await session.negotiateShutdown({ signal: request.signal })`（完成
     `saveOpenDraft` + `submitBundleResult` 并在通道仍开启时
     `drainReports()`）。
   - 同时 `runOpenLifecycle` 在 `await active.closed`
     之后引入一个**响应帧刷写栅栏**（`await waitForShutdownResponseFlush()`，或由
     `context.ts` 的 `activeShutdownCount` 保持 IPC ref 直至
     `port.send(responseFrame, callback)` 完成后再执行
     `activeChannel.close()`）：
     1. 保证 `saveOpenDraft` 与 `submitBundleResult` 期间，Host 与子进程双方的
        `ipab.mcp` 及 IPC 通道均处于存活状态，不会被提前断开中止；
     2. 保证 `ShutdownResponseFrame`（含 `DRAFT_SUSPENDED` 摘要）一定先刷入 OS
        IPC 管道并触发回调，再由 `runOpenLifecycle` 执行
        `activeDraining.drain()` → `activeServer.close()` →
        `activeChannel.close()` 并自然退出（退出码 `0`），绝不丢帧。
4. **App 自定义扩展点**：
   - `RunEditorOptions<Model>` 与 `RunViewerOptions<Model>` 新增可选
     `readonly onShutdownRequest?: (request: ShutdownRequest, session: OpenSession<Model>) => Promise<ShutdownDecision | void> | ShutdownDecision | void;`，并在
     `@ipab/open-sdk`、`./editor`、`./viewer` 导出相关类型，支持特定 Open
     App 在异步后台任务进行中自定义拒绝。

---

### 问题 4：System Console 与 Daemon 控制面去耦合方案

> 调研问题：如何从 `SystemConsoleHost`、`SessionRegistry` 与 Console 前端移除对
> `open` / `readOnly` / `dirty` / `hasSaveTool` / `hasFinishTool` 及 `save` /
> `discard`
> 动作的业务耦合，将运行中非自身会话入口统一为「关闭（协商退出）」与「强制终止（Force
> Kill）」，同时完整保留已结束会话的 `remove` / `remove-with-output`
> 守卫与自关保护？

#### 4.1 动作集合与权限矩阵收敛

`ConsoleCloseAction` 从 7 个动作收敛为 **5 个纯 OS 级动作**（彻底移除 `"save"`
与 `"discard"`）：

```ts
export type ConsoleCloseAction =
  "close" | "kill" | "cleanup" | "remove" | "remove-with-output";
```

`SystemConsoleHost.allowedCloseActions(target, isSelf)` 新规则（**零 `mode` /
`readOnly` / `dirty` / `hasSaveTool` / `hasFinishTool` 分支**）：

| 目标条件                                                                                                                                    | 允许动作列表                                                                                                                                                                                                                                                                                                                            | 说明                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `isSelf === true`（System Console 自身会话）                                                                                                | `[]`                                                                                                                                                                                                                                                                                                                                    | 严格保留自关保护                                                                                                                    |
| 运行中：`status ∈ {"starting", "active", "detached"}`                                                                                       | `["close", "kill"]`                                                                                                                                                                                                                                                                                                                     | 全类型 App（Open Editor、Viewer、`exec`、MCP App、Web App、CLI-origin）完全一致                                                     |
| 正在退出中：`status === "closing"`                                                                                                          | 若 `pid !== null && processAlive`：`["kill"]`；若 `targetKind === "session" && pid !== null && !processAlive`：`["cleanup"]`；若 `pid === null`：`[]`                                                                                                                                                                                   | 不再卡死；`negotiation_response` 超时会恢复 `active/detached` 从而同时允许重试 `close` 与 `kill`；**严格拒绝未知 PID 的 `cleanup`** |
| 异常态：`status ∈ {"crashed", "interrupted", "disconnected"}`                                                                               | 若 `pid !== null && processAlive`：`["kill"]`；**仅当 `pid !== null && processAlive === false`** 且 `targetKind === "session"` 时允许 `["cleanup"]`（且满足终态无 hold 时附带 `remove` / `remove-with-output`）；若 `pid === null`（存活状态未知，如 `disconnected` 且无 PID）：**拒绝 `cleanup`**（`[]`，引导使用 `ipab doctor` 核查） | **100% 保留既有 `daemon-session-registry.ts:5627` 未知 PID / 存活进程 `cleanup` 守卫**，`cleanup` 严格区别于协商退出                |
| 终态且无存活进程：`status === "finished"` 或已确认死亡（`pid !== null && !processAlive` 或历史 `history` 记录）的 `crashed` / `interrupted` | 若无 `hasActiveRetentionHold`：`["remove"]`，有 `outputPath && outputCid` 时额外包含 `"remove-with-output"`                                                                                                                                                                                                                             | **100% 完整保留 `OutputGuardAssessment`（路径存在性、CID 一致性、跨会话引用拦截）与内部 retention 保护**                            |

#### 4.2 逐文件去耦合改造清单

| 模块与文件                                                         | 移除的业务耦合                                                                                                                                                                                                                                                       | 替换后的 OS 级实现                                                                                                                                                                                   |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/daemon-session-registry.ts`                          | 移除 `SessionReadOnlySnapshot` 中的 `hasSaveTool`、`hasFinishTool`、`hasCancelTool`；移除 `closeSessionVerified` 中约 400 行 `save` / `finish` / `cancel` MCP 工具调用分支；移除 `closeSession` 的 `suspendDirtyDraft` 与 Open 工具嗅探及盲目 `clearOpenDraftForRun` | `closeSessionVerified({ sessionId, action: "close" \| "cleanup", waitTimeoutMs? })` 统一委托 `requestGracefulShutdown()`，返回包含 `negotiation: ShutdownNegotiationDetail` 的权威结果               |
| `apps/cli/src/system-console.ts`                                   | 从 `ConsoleCloseAction`、`closePreview`、`closeCommit`、`allowedCloseActions`、`computeControlVersion` 中移除 `"save"` / `"discard"` 与 `dirty` / `hasSaveTool` / `hasFinishTool` / `pendingDraft` 分支；删除 `kill` 警告中「改用先保存再关闭」文案                  | `CloseOperationRecord` 新增 `negotiation?: ShutdownNegotiationDetail \| null`，`status` 扩展支持 `"rejected"` 与 `"timed_out"`；旧 SQLite 历史记录反序列化时向后兼容缺省 `negotiation`               |
| `apps/cli/src/daemon-embed-session.ts`                             | 移除 `executeEphemeralCleanup` 中 `dirtyPolicy === "save"` 代调子会话 `save` / `open_save` MCP 工具的越界代码                                                                                                                                                        | 临时子会话回收统一调用 `closeSessionForEmbed(childSessionId, "embed_parent_cleanup")` 走协商退出；被拒或超时自动提升为 `managed` + `detached`（详见 `Supplemental.md` 补充问题 2）                   |
| `bundles/system-console/src/server/app.ts`                         | `closePreviewInput` Zod schema 移除 `"save"` / `"discard"`；`console_close_commit` / `console_close_status` 文本摘要移除 `savedConfirmed`                                                                                                                            | `action: z.enum(["close", "cleanup", "kill", "remove", "remove-with-output"])`；摘要如实输出 `outcome` 与 `appReason`                                                                                |
| `bundles/system-console/src/shared/model.ts` & `sessions-model.ts` | 移除 `"save"` / `"discard"` 类型、文案与 `describeSaveConfirmationFact`                                                                                                                                                                                              | 新增 `ShutdownNegotiationDetail` 与 `describeNegotiationFact(op)` 四态展示 helper                                                                                                                    |
| `bundles/system-console/src/shared/CloseConfirmDialog.tsx`         | 彻底删除 `showDirtyThreeWay`（「保存并退出 / 放弃改动并退出」三路弹窗）                                                                                                                                                                                              | 统一为简洁的 OS 级二次确认弹窗（`close` / `kill` / `cleanup` / `remove` / `remove-with-output`），完整保留 `OutputGuard` 守卫告警与 `CONSOLE_STALE_TARGET` / `CONSOLE_CONFIRMATION_EXPIRED` 重预览流 |
| `bundles/system-console/src/shared/SessionInspector.tsx`           | 删除 `normalCloseEntryAction` 的 `save -> close -> discard` 优先级判断；结果面板删除「保存确认」行                                                                                                                                                                   | 运行中非自身会话固定展示 **关闭**（`close`）与 **强制终止**（`kill`）；结果面板展示 **协商结果** 四态与对应引导按钮（详见 `Supplemental.md` 补充问题 5）                                             |
| `bundles/system-console/src/shared/EmbeddedSessionFrame.tsx`       | 删除 Console 越界替子会话触发「保存并关闭 / 丢弃修改并关闭」的工具条                                                                                                                                                                                                 | 临时面板关闭统一触发协商退出或显式「保留在后台」分离（详见 `Supplemental.md` 补充问题 2）                                                                                                            |

> 注：Session
> Inspector 的**只读观测区**（「现在怎样」「留下了什么」）仍可继续如实展示 App 主动上报的
> `confirmedCid`、`pendingDraft`
> 等观测事实，仅**控制面关闭动作**严格做到 App 业务零耦合。

---

### 问题 5：多关闭入口的统一语义

> 调研问题：除 System Console 外，`ipab session close`、MCP
> `session_close`、Browser Host `POST /ui/sessions/:id/close`、`detached`
> 空闲超时回收、Embedded 子 Session 回收（`embed_parent_cleanup`）与 Daemon 关停（`/v1/daemon/shutdown`）如何统一接入或协同新的协商退出协议？

所有 7 个关闭入口全部收敛到 `SessionRegistry` 唯一核心方法
`requestGracefulShutdown(sessionId, options)`（内部处理 Daemon-origin
IPC 协商、CLI-origin 心跳转发协商及存量兼容降级），语义矩阵如下：

| 关闭入口                                                                            | 传入 `reason`            | `exited_gracefully` 行为                                                                                                                                     | `rejected` 行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `timed_out` 行为                                                                                                                                           | `exited_abnormally` 行为                                                                       | 备注                                                                                                                          |
| ----------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **1. System Console** (`closeCommit` → `closeSessionVerified`)                      | `"user_close"`           | 返回 `status: "completed"`, `outputCid`, `negotiation`                                                                                                       | 返回 `status: "rejected"`, 展示 `appReason`；会话保持存活                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 返回 `status: "timed_out"`, 展示 `timeoutPhase`；绝不强杀                                                                                                  | 返回 `status: "failed"`, 展示 `exitCode`/`signal`                                              | 唯一提供两步票据确认 + UI 四态引导                                                                                            |
| **2. CLI `ipab session close <id>`** (`POST /v1/sessions/:id/close`)                | `"user_close"`           | HTTP 200，打印 `Closed session ...`（含可选 `appReason` 与 `outputCid`），退出码 `0`；若带 `--publish <target>` 且有 `outputCid`，在退出后执行显式发布       | HTTP 409 `SESSION_CLOSE_REJECTED`，stderr 打印 App 拒绝原因，退出码 `1`，会话存活                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | HTTP 409 `SESSION_CLOSE_TIMEOUT`，stderr 提示未强杀及 `ipab session kill` 指引，退出码 `1`                                                                 | HTTP 409 `SESSION_EXITED_ABNORMALLY`，stderr 报告异常退出码，退出码 `1`                        | 废弃 `--save` / `--discard` 业务参数：若显式传入返回清晰迁移提示（代码不再代调 `save`/`cancel`）                              |
| **3. MCP `session_close`** (`apps/cli/src/daemon-mcp.ts`)                           | `"user_close"`           | 返回 `okResult`，`structuredContent` 包含 `outcome: "exited_gracefully"`, `outputCid`, `negotiation`（以及可选 `published`）                                 | 返回 `isError: true` + `structuredContent: { outcome: "rejected", appReason, appCode, canForceKill: true }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 返回 `isError: true` + `structuredContent: { outcome: "timed_out", timeoutPhase, canForceKill: true }`                                                     | 返回 `isError: true` + `structuredContent: { outcome: "exited_abnormally", exitCode, signal }` | 令调用方 Agent 能精准理解拒绝原因并决定下一步，不再误判为工具崩溃                                                             |
| **4. Browser Host `POST /ui/sessions/:id/close`** (`daemon-browser-host.ts`)        | `"user_close"`           | HTTP 200，页面顶部 Banner 展示结束状态与 `outputCid`（及 `appReason` 摘要）                                                                                  | HTTP 409，页面 Banner 醒目展示 App 拒绝原因，会话 iframe 保持可交互                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | HTTP 409，页面 Banner 提示超时未强杀、可重试或回 Console 强制终止                                                                                          | HTTP 409，页面 Banner 展示异常退出信息                                                         | Browser Host 页面不再维护独立的 `close-save-btn` 代调逻辑，关闭按钮统一发起 `/close` 协商                                     |
| **5. `detached` 空闲超时回收** (`scheduleIdleTimer`)                                | `"idle_timeout"`         | 静默正常收尾，状态迁移为 `finished`（`reason.code: "idle_timeout"`）；Open App 自动 Hot Exit 暂存草稿                                                        | 保持 `detached`，写入诊断日志，**以完整 `idleTimeoutMs`（至少 60s）重新调度下一次检查，避免死循环重试**                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 写入诊断日志，**绝不强杀**；保留会话可见供用户核验                                                                                                         | 迁移为 `crashed` / `interrupted`，写入诊断日志                                                 | 移除 Daemon 侧 `suspendDirtyDraft: true` 特判                                                                                 |
| **6. Embedded 子 Session 回收** (`closeSessionForEmbed`)                            | `"embed_parent_cleanup"` | 临时子会话正常关闭，返回 `{ kind: "closed" }`                                                                                                                | **绝不强杀**；将子会话从 `ephemeral` 提升为 `managed` + `detached`（在 Console 会话列表可见），返回 `{ kind: "kept-dirty-detached", reason: appReason }`                                                                                                                                                                                                                                                                                                                                                                                                                            | **绝不强杀**；提升为 `managed` + `detached` 并记录诊断                                                                                                     | 正常转为 `crashed` / `interrupted`                                                             | 移除 `daemon-embed-session.ts` 越界调用 `save` 工具的代码                                                                     |
| **7. Daemon 关停** (`/v1/daemon/shutdown` → `SessionRegistry.shutdown({ force? })`) | `"daemon_shutdown"`      | 并行通知所有受管会话，全部在关停预算（协商 ≤ 4s + 退出 ≤ 2s，总计 ≤ 6s < `stopDaemon` 10s 上限）内完成优雅退出并持久化 `sessions.json`，随后 Daemon 正常退出 | **关键修正（防 IPC 断连误杀）**：因为 Daemon 一旦退出，子进程 IPC 管道随即断开（`context.ts:285`）并导致存活 Open Session 被迫 abort！因此默认优雅关停（`force !== true`）若存在任意会话显式拒绝（或草稿暂存失败），**必须拒绝对 Daemon 执行关停**：保持拒绝会话与 Daemon 同时存活可用，返回 HTTP `409 Conflict`（`code: "DAEMON_SHUTDOWN_REJECTED"`，附 `rejectedSessions: [{ sessionId, appReason, appCode }]`）。仅当用户显式传入 `force: true`（`ipab daemon stop --force` / `{ force: true }`）或 Daemon 收到 OS `SIGINT`/`SIGTERM` 时，先做尽力而为的协商通知再执行强制收尾。 | 默认优雅关停（`force !== true`）若存在未退出会话同样拒绝静默杀停并返回 HTTP 409（含超时会话列表）；显式 `force: true` 时标记 `disconnected` 并回收孤儿进程 | 迁移为 `crashed` / `interrupted` 并持久化                                                      | 移除 `shutdown()` 中手写 `dirtyToSuspend` + 调用 `session_suspend` MCP 工具的特判；`ipab daemon stop` 新增 `--force` 显式选项 |

> 关于 `POST /v1/sessions/:id/close` 与 MCP `session_close` 的 `save`
> 旧参数：为了在过渡期不因外部旧脚本带 `save: false`
> 意外崩溃，对于仅透传可选旧字段的调用，若传入 `save: true` 则明确返回
> `VALIDATION_ERROR` 引导先调用 App 自身保存工具再关闭；若省略或 `save: false`
> 则统一走协商退出（绝不执行越界业务保存或强行丢弃草稿）。

---

### 问题 6：存量/旧版 App 与 CLI-origin 会话的兼容降级

> 调研问题：对未注册协商退出处理器的存量/第三方 App、只读/无状态 `exec`
> App 以及无子进程句柄的 CLI-origin 会话，Host 如何安全探测并执行兼容降级关闭，且在失败或超时时绝不静默升级为 Force
> Kill？

#### 6.1 探测机制与启动竞态防护（无需业务嗅探，三步确定能力）

1. **启动期竞态保护（`status === "starting"`）**：App 尚在初始化（可能尚未执行到
   `context.onShutdownRequest(...)` 注册行）时，**严禁直接下发协商帧并把
   `unhandled` 误判为存量旧 App**。Host 先在 `negotiationTimeoutMs` 预算内等待
   `managedApp.ready` 就绪；若在等待预算内仍未就绪，直接返回
   `outcome: "rejected"`（`appCode: "APP_STARTING"`,
   `appReason: "应用尚在启动初始化阶段，暂未就绪协商退出；请稍后重试关闭或显式执行「强制终止」。"`），不干扰启动过程。
2. **握手期 / 注册期能力确认**：
   - Daemon-origin：`apps/cli/src/context.ts` 在 `handshake` 请求中附带
     `clientCapabilities: ["shutdown-negotiation"]`，三大 IPC 分发器记录
     `childSupportsShutdownFrames = true`；同时 Layer 0 `ContextHandler`
     记录子进程是否已调用过 `beginOpenSession`（即激活了 `"open-session"`
     能力，属可写/状态化 Open 会话范畴，此为纯 Layer
     0 扩展调用事实，不涉及任何 MCP 工具或业务脏态嗅探）。
   - CLI-origin：`RegisterCliSessionParams`（`POST /v1/sessions/register`）新增
     `capabilities?: readonly string[]`，新版 CLI 注册时显式声明
     `capabilities: ["shutdown-negotiation"]`。Host 在写入 `pendingCloseRequest`
     前**必须先校验 `session.cliCapabilities.has("shutdown-negotiation")`**。
3. **协商期零延迟探测**：仅在目标已就绪后，Host 下发 `ShutdownRequestFrame`：
   - App 已注册 `onShutdownRequest` → 进入标准二阶段协商（`accepted` /
     `rejected`）。
   - App 未注册 `onShutdownRequest`（存量/第三方 Bundle 运行在当前 `child.js`
     中）→ `context.ts` **立即（< 1ms）**回传
     `decision: "unhandled"`，Host 进入下方分类安全降级。

#### 6.2 分类兼容降级矩阵（严格守住「零静默丢编辑、零静默 Force Kill」）

| 场景类别                                                                                   | 探测信号                                                                                                                        | 安全兼容降级动作                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 等待退出后的四态判定                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1. 未注册处理器的存量 Open 会话（已激活 Layer 0 `beginOpenSession`）**                  | `decision: "unhandled"` 且 Layer 0 已记录 `openSessionActivated === true`                                                       | **严禁关闭 `ipab.mcp` 通道！**（因为旧版 `@ipab/open-sdk` `run.ts:399` 将通道断开视为 `cancelOpenSession` 中止，会直接静默丢失用户未保存编辑！）Host 保持通道与进程完好，不发送任何信号。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 立即返回 **`outcome: "rejected"`**（`decision: "unhandled"`, `usedLegacyFallback: true`, `appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER"`, `appReason: "该存量 Open 应用未注册协商退出处理器，直接断开通道可能导致未保存编辑丢失；请回到应用内手动关闭，或显式执行「强制终止」。"`）              |
| **A2. 未注册处理器的存量无状态/普通 MCP App（未激活 `open-session`，有 `ipab.mcp` 通道）** | `decision: "unhandled"` 且 `!openSessionActivated` 且存在 `channelEndpoint`                                                     | 1. 撤销子 Embed、分离父 Embed；<br>2. 关闭 `downstreamClient` 与 `ipab.mcp` `KernelChannelEndpoint`（`reason: "graceful_shutdown_fallback"`）——所有标准 ABI-1 MCP App 均监听 `channel.onClose` 并退出；<br>3. 等待 `managedApp.exited`（上限 `exitGraceMs = 3000ms`）。**不调用任何业务工具，不发送 `SIGKILL`**                                                                                                                                                                                                                                                                                                                                                                               | - `code === 0 && !signal` → `exited_gracefully`（`usedLegacyFallback: true`）<br>- 非零退出/信号 → `exited_abnormally`<br>- 超时未退 → **`timed_out`（`timeoutPhase: "process_exit"`, `usedLegacyFallback: true`），绝不强杀**                                                               |
| **B. 未注册处理器的存量非 MCP / `exec` / 旧版 Web App（无 `ipab.mcp` 通道）**              | `decision: "unhandled"` 且无 `channelEndpoint`                                                                                  | - **已结束的一次性 `exec` App**：幂等返回 `exited_gracefully`。<br>- **仍在运行的未注册非 MCP App（Windows 与 POSIX 统一策略）**：**两端均严禁盲目发送 `SIGTERM` 或 `SIGKILL`**（Windows 上 `child.kill("SIGTERM")` 等同 `TerminateProcess` 强杀；POSIX 上对未知未注册状态化进程盲发 `SIGTERM` 亦可能丢数据或异常信号退出）。保持进程存活，直接诚实上报未退出并引导用户手动处理或显式执行 Force Kill。                                                                                                                                                                                                                                                                                        | 返回 **`outcome: "timed_out"`**（`decision: "unhandled"`, `timeoutPhase: "negotiation_response"`, `usedLegacyFallback: true`, `appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER"`, `appReason: "该存量应用未注册协商退出处理器且无安全关闭通道，进程仍在运行；请手动结束或显式执行「强制终止」。"`） |
| **C1. 新版 CLI-origin 会话（已声明 `capabilities: ["shutdown-negotiation"]`）**            | `session.cliCapabilities.has("shutdown-negotiation") === true`                                                                  | 1. Daemon 写入 `pendingCloseRequest: { requestId, reason, graceMs, requestedAt }`；<br>2. CLI 心跳（500ms）拿到后经本机 `child` IPC 下发 `ShutdownRequestFrame`（若超时取消则经心跳 `cancelRequestId` 转发 `ShutdownCancelFrame`）；<br>3. CLI 经 `POST /v1/sessions/:id/heartbeat` 增量字段 `shutdownAck` 即时回传 `accepted` / `rejected` / `unhandled`；<br>4. 若 `accepted` → App 退出 → CLI 将 `runs.finish` 的权威 `exitCode`/`signal`/`cancelled`/`outputCid` 写入 `unregister`；若 `rejected` → Daemon 立刻唤醒等待者并恢复 `active`/`detached`；若 `unhandled` → CLI 执行与上表 A1/A2/B 完全一致的安全降级（**彻底移除旧版 `cli-daemon.ts` 第 498 行 2 秒自动 `SIGKILL` 定时器！**） | 完整支持权威四态：`exited_gracefully` / `rejected` / `timed_out` / `exited_abnormally`（含真实 `exitCode`/`signal`）                                                                                                                                                                         |
| **C2. 旧版 CLI-origin 会话（未声明 `"shutdown-negotiation"`）**                            | `!session.cliCapabilities.has("shutdown-negotiation")`                                                                          | **严禁向其下发 `pendingCloseRequest`！**（因为旧版 `cli-daemon.ts:535` 在缺省 `save` 时会直接走 `stop(..., 130)` 并在 2 秒后 `SIGKILL` 强杀子进程！）Host 不触碰进程、不修改会话运行状态。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 立即返回 **`outcome: "rejected"`**（`decision: "unhandled"`, `usedLegacyFallback: true`, `appCode: "LEGACY_CLI_UNSUPPORTED"`, `appReason: "该会话由旧版 CLI 启动，不支持安全协商退出；请在对应终端中手动关闭，或显式执行「强制终止」。"`）                                                   |
| **C3. 新版 CLI-origin 但心跳无响应 / 失联**                                                | 已声明能力，但在 `cliWaitTimeoutMs`（默认 `negotiationTimeoutMs + exitGraceMs = 8000ms`）内未收到 `shutdownAck` 或 `unregister` | 1. 先检查 `session.pid` 存活：若 PID 已死，直接诚实迁移为 `disconnected` / `crashed`；<br>2. 若 PID 仍存活：清除 `pendingCloseRequest` 并置 `cancelRequestId`，**绝不自动调用 `killProcessTree`**；若心跳仍到达则恢复 `active`/`detached`，否则标记 `disconnected`                                                                                                                                                                                                                                                                                                                                                                                                                            | 返回 `outcome: "timed_out"`（`timeoutPhase: "negotiation_response"`, `usedLegacyFallback: false`），明确提示检查终端 CLI 进程、重试或显式执行 Force Kill                                                                                                                                     |

#### 6.3 CLI-origin 能力声明、协商回执与权威退出证据（`daemon-session-registry.ts` & `daemon-api.ts` & `daemon-client.ts`）

```ts
export interface RegisterCliSessionParams {
  // ...既有字段保持不变...
  /** CLI 宿主声明支持的生命周期能力，例如 ["shutdown-negotiation"]。 */
  readonly capabilities?: readonly string[];
}

export interface SessionCloseRequestSignal {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt: string;
}

export interface SessionShutdownAckInput {
  readonly requestId: string;
  readonly decision: "accepted" | "rejected" | "unhandled";
  readonly reason?: string;
  readonly code?: string;
}

export interface UnregisterCliSessionParams {
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly crashed?: boolean;
  readonly error?: string | null;
  /** 权威底层退出码（来自 child close 事件 / runs.finish）。 */
  readonly exitCode?: number | null;
  /** 权威底层终止信号（如 "SIGTERM" / "SIGKILL"）。 */
  readonly signal?: string | null;
  /** 是否被判定为取消退出（runs.finish record.status === "cancelled"）。 */
  readonly cancelled?: boolean;
}
```

- `POST /v1/sessions/:id/heartbeat`：
  - 请求体增量支持可选
    `shutdownAck?: SessionShutdownAckInput`；响应体增量支持可选
    `cancelRequestId?: string | null`（当 Daemon 侧协商超时或被取消时通知 CLI 转发
    `ShutdownCancelFrame`）。
  - 当 `decision === "rejected"`：Daemon 校验 `requestId` 匹配当前
    `pendingCloseRequest`，立即清除 `pendingCloseRequest`、唤醒
    `cliCloseWaiters` 并恢复会话为 `active`/`detached`。
  - 当 `decision === "accepted"` 或 `"unhandled"`：Daemon 进入 `process_exit`
    等待期，直至 `POST /v1/sessions/:id/unregister` 携带权威
    `exitCode`/`signal`/`cancelled`/`outputCid` 到达。
- `unregisterCliSession` 权威四态对账：
  - 仅当
    `crashed !== true && cancelled !== true && signal == null && (exitCode === 0 || exitCode === undefined)`
    时判为 `exited_gracefully`（状态 `finished`）；
  - 其余非零 `exitCode`、非空 `signal`、`cancelled === true` 或
    `crashed === true` 一律判为 `exited_abnormally`（按 `isExternalInterruption`
    映射为 `interrupted` 或 `crashed`），并如实填充 `negotiation.exitCode` 与
    `negotiation.signal`，与 Daemon-origin 语义完全等价。

---

## 端到端变更与验证总览

| 层次                                     | 涉及包 / 文件                                                                                                                                                                                                                                                          | 关键改动                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Layer 0 协议与 SDK**                   | `packages/app-sdk/src/{types,protocol,index,legacy-adapter}.ts`                                                                                                                                                                                                        | 定义 `ShutdownRequest`、含二阶段 `finalize` 的 `ShutdownDecision`、`IpabShutdownNegotiationExtension`、`ShutdownRequestFrame`/`ShutdownCancelFrame`/`ShutdownResponseFrame`、`hasShutdownNegotiation`、`registerShutdownHandler`                                                                                    |
| **Layer 0 Host/Child IPC（三大分发器）** | `apps/cli/src/{context,ipc,cli-daemon,daemon-session-registry,runtime}.ts`                                                                                                                                                                                             | `context.ts` 实现二阶段 LIFO、`activeShutdownCount` IPC 引用保护、`ShutdownCancelFrame` 中止与 `unhandled` 快速回传；`ipc.ts`（`ContextServer`）、`cli-daemon.ts`（CLI-origin）与 `daemon-session-registry.ts`（`startInProcessManagedApp` 降级）三大分发器统一支持 `ShutdownResponseFrame` 与 `handshake` 能力探测 |
| **Layer 1 & 2 SDK**                      | `packages/mcp-apps-sdk/src/{types,server,embedded-session-types}.ts`<br>`packages/open-sdk/src/{run,session,index,editor/index,viewer/index}.ts`<br>`packages/web-app-sdk/src/index.ts`                                                                                | 三大框架 SDK 全部以二阶段 `finalize()` 默认接线 `onShutdownRequest` 并校验 `signal.aborted`；`open-sdk` 新增队列原子 `negotiateShutdown()`（保留未决 `pendingDraft`、脏态 Hot Exit、不可暂存或失败时拒绝）                                                                                                          |
| **Daemon 控制面**                        | `apps/cli/src/{daemon,daemon-session-registry,daemon-api,daemon-client,daemon-mcp,daemon-browser-host,daemon-embed-session,system-console,cli}.ts`                                                                                                                     | 统一 `requestGracefulShutdown()` 四态引擎、`settledExit` 原子晚到退出交接、`killSession()` 诚实存活复核、CLI-origin 能力声明与权威退出证据、Daemon 优雅关停遇拒返回 HTTP 409 + `--force`；移除所有控制面 `save`/`finish`/`discard` 耦合与隐式 `SIGKILL`，保留未知 PID `cleanup` 守卫                                |
| **内置 App 与模板**                      | `bundles/system-console/src/{server/app,shared/{model,sessions-model,CloseConfirmDialog,SessionInspector,ConsoleApp,EmbeddedSessionFrame}}.tsx`<br>`bundles/swarm-explorer/src/server/app.ts`<br>`bundles/{open-note,template-viewer,testcase-viewer}` & `templates/*` | System Console 前后端彻底去耦合与四态结果面板；`system-console` 与 `swarm-explorer` 以 `finalize()` 显式接线 `onShutdownRequest`；其余内置 App 与模板经 SDK 自动获得支持                                                                                                                                            |
