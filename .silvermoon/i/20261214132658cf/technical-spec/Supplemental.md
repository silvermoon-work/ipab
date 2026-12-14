# 补充技术规格：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> Idea ID：`20261214132658cf`（alias：`graceful-shutdown-negotiation`）
> 本文件与 [Spec.md](./Spec.md) 配套，逐条回应 `research-scope/Spec.md` 中标记为
> `[ ]` 的 5 项补充工程与体验问题。

---

## 其他补充问题（调研结果与设计结论）

### 补充问题 1：宽限期、并发与幂等重入

> 调研问题：协商通知响应超时与进程退出宽限期如何划分，面对重复触发关闭、协商中途 App 主动退出、协商期间显式触发 Force
> Kill 或 Daemon 关停时如何保证幂等与无竞态？

#### 1.1 两阶段超时预算划分

将单次协商退出的等待窗口拆分为两个语义正交的阶段，避免把「App 正在写本地草稿」与「进程排空退出」混为一谈：

| 阶段                        | 参数名                                     | 默认值                                                                                   | 可配置区间          | 语义与超时处理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1：协商响应超时**   | `shutdownNegotiationTimeoutMs`             | `5_000 ms`                                                                               | `500 .. 30_000 ms`  | Host 发出 `ShutdownRequestFrame`（附 `graceMs = shutdownNegotiationTimeoutMs`）后等待 `ShutdownResponseFrame`。App 侧 `context.ts` 绑定 `request.signal`。超时时 Host **立即发送 `ShutdownCancelFrame`**（CLI-origin 同步置 `cancelRequestId`）中止子进程 `request.signal`、清空 `closingPromise` 并同步检查 `settledExit`（若无晚到退出则恢复 `active`/`detached`），返回 `timed_out`（`timeoutPhase: "negotiation_response"`），**绝不强杀**；同时诚实说明若子进程事件循环卡顿后仍延迟退出，将由 `settledExit` 原子接管终态。 |
| **Phase 2：进程退出宽限期** | `graceMs`（`DEFAULT_CLOSE_EXIT_GRACE_MS`） | `3_000 ms`                                                                               | `500 .. 30_000 ms`  | App 回复 `decision: "accepted"`（或触发安全通道降级）后，等待 `managedApp.exited`（含 `ipab.mcp` 排空、`runs.finish` 与日志刷盘）。超时时**原子执行** `session.closingPromise = undefined; if (session.settledExit) applyManagedAppExit(...)`（消除竞态窗口）；若仍未退出则保留 `closing`（通道已断）或恢复运行态，返回 `timed_out`（`timeoutPhase: "process_exit"`），**绝不强杀**。                                                                                                                                           |
| **Daemon 关停联合预算**     | `shutdown({ force? })` 内部收紧值          | Phase 1 `min(negotiationMs, 4_000 ms)` + Phase 2 `min(graceMs, 2_000 ms)` = `≤ 6_000 ms` | 固定上限 `6_000 ms` | 并行通知全部受管会话，总耗时严格小于 `stopDaemon`（`apps/cli/src/daemon.ts` 第 946 行）的 `10_000 ms` 上限。默认优雅关停（`force !== true`）若任一会话拒绝或超时，**拒绝关停 Daemon 并返回 HTTP 409（`DAEMON_SHUTDOWN_REJECTED`）**，防止 Daemon 退出断开 IPC 管道误杀存活 Open Session；显式 `force: true`（`ipab daemon stop --force`）或 Daemon 收到 OS `SIGINT`/`SIGTERM` 时在尽力协商后继续关停。                                                                                                                          |

> 正常路径耗时估算：Open App 脏态本机派生 `deriveBundle` + `saveOpenDraft` +
> `submitBundleResult` 通常仅需 20–300 ms；`ipab.mcp` 排空与进程退出通常 < 100
> ms。`5s + 3s = 8s` 的最坏交互等待远低于 MCP 下游 30s 超时且对用户无卡死感。

#### 1.2 并发与幂等重入矩阵

| 并发场景                                                                              | 确定性处理策略                                                                                                                                                                                                                | 关键防竞态约束                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 重复触发 `close`（Console / CLI / MCP 同时调用）**                               | **单飞合并（Single-Flight）**：复用同一个 `session.closingPromise`，绝不向同一子进程并发发送第二帧 `ShutdownRequestFrame`。                                                                                                   | 仅首次调用分配 `requestId`；后到调用共享同一 `ShutdownNegotiationDetail` 结果。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **2. 协商中途 App 主动退出**（例如用户在 App UI 内点关闭恰好与 Console 点击关闭并发） | Host 同时竞争 `Promise.race([responsePromise, managedApp.exited])`。若 `managedApp.exited` 先到达：                                                                                                                           | - `exit.code === 0 && !exit.signal && !exit.cancelled` → **直接判为 `exited_gracefully`**（不得误报 IPC 断连错误或 `timed_out`！）；<br>- 非零退出或信号 → 判为 `exited_abnormally`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **3. 协商进行中显式触发 `Force Kill`**                                                | `killSession()` 具有最高抢占优先级并执行诚实存活核验：                                                                                                                                                                        | 1. 设置 `session.killedByUser = true`，中止当前协商 `AbortController` 并发送 `ShutdownCancelFrame`；<br>2. 执行 `killProcessTree` 与 `cancelRun(exitCode: 137)`，随后实测 `const stillAlive = session.pid !== null && isProcessAlive(session.pid)`；<br>3. 若 `!stillAlive`（确认已退出）：原子迁移为 `interrupted`（`reason.code: "user_cancelled"`, `signal: "SIGKILL"`, `processExited: true`），被抢占的 `close` 协程禁止覆盖状态并诚实返回 `outcome: "exited_abnormally"`；<br>4. 若 `stillAlive`（未能确认退出）：**严禁伪造 `signal: "SIGKILL"` + `processExited: true`**，如实返回 `status: "uncertain"`, `processExited: false` 供用户核验。 |
| **4. 协商进行中触发 `Daemon shutdown({ force? })`**                                   | `shutdown()` 检查 `session.closingPromise`：若已有协商在进行，直接复用等待其完成（受 6s 预算约束），不再重复发送 `ShutdownRequestFrame`。                                                                                     | 避免向同一子进程发送冲突的 `user_close` 与 `daemon_shutdown`；若 `force !== true` 且该在途协商最终返回 `rejected` / `timed_out`，Daemon 同样返回 HTTP 409 保持存活。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **5. 对已处于终态 `finished` 的会话重复 `close`**                                     | 幂等直接返回 `{ status: "finished", outcome: "exited_gracefully", outputCid, ... }`。                                                                                                                                         | 不报错、不二次修改历史记录。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **6. 超时后迟到的 `ShutdownResponseFrame` 或竞态窗口晚到退出**                        | Host 发送 `ShutdownCancelFrame` 并清理 `pendingShutdown`（三大 IPC 分发器对旧 `requestId` 回复帧静默丢弃）；`managedApp.exited` 写入 `session.settledExit`，`close` 退出时原子检查 `settledExit` 触发 `applyManagedAppExit`。 | 既不污染后续重试的 `requestId`，又彻底消除 `closing` 永久卡死窗口。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

---

### 补充问题 2：`@ipab/mcp-apps-sdk` 与嵌入式子 Session 协作

> 调研问题：`@ipab/mcp-apps-sdk`
> 与嵌入式子 Session 协作：父 Session 或嵌入式子 Session 收到协商退出通知时，子 Session 清理、viewport 撤销、MCP
> Server/Channel 拆卸顺序以及 `EmbeddedSessionFrame` 的交互应如何衔接？

#### 2.1 `@ipab/mcp-apps-sdk` 自动接线（`packages/mcp-apps-sdk/src/types.ts` & `server.ts`）

- `StartMcpAppOptions` 新增可选属性：
  ```ts
  export interface StartMcpAppOptions {
    readonly context?: IpabAppContext;
    readonly mcpApp: McpAppDefinition;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly maxAssetBytes?: number;
    readonly signal?: AbortSignal;
    /** 可选的自定义协商退出钩子；返回 { accepted: false, reason } 可拒绝关闭。 */
    readonly onShutdownRequest?: ShutdownRequestHandler;
  }
  ```
- `startMcpApp()` 在 `server.connect(transport)` 成功后调用
  `registerShutdownHandler(context, async (request) => { ... })`，遵循**二阶段
  `finalize()` 契约**，并在 `close()` 完成时自动注销：
  1. **Phase A（Veto）**：若调用方提供了
     `options.onShutdownRequest`，优先执行。若其返回
     `{ accepted: false, ... }`，直接返回该拒绝结果，**不关闭 `server` 与
     `channel`**。若通过，返回
     `{ accepted: true, reason?, code?, finalize }`（把自定义 `finalize`
     与 SDK 拆卸串联）。
  2. **Phase B（`finalize`）**：先检查
     `if (request.signal.aborted) return;`（遵守 `ShutdownCancelFrame`
     取消栅栏），随后执行自定义 `finalize?.()` 并调用
     `await close("shutdown_negotiation")`（关闭 `McpServer` 与 `ipab.mcp`
     通道，解析 `running.closed`）。
  3. `context.ts` 的 `activeShutdownCount` 保持 IPC ref 直至
     `ShutdownResponseFrame` 刷盘回调完成后再 `maybeUnrefPort()`，主入口
     `startMcpApp().then(r => r.closed)` 正常结束，进程退出码 `0`。

#### 2.2 父 / 子嵌入式会话拆卸顺序（杜绝拒绝后误拆视图）

##### 场景 A：父 Session 收到协商退出通知（如父 App 嵌有子会话）

```text
1. Host 向父 Session 发送 ShutdownRequestFrame（此时不撤销、不分离任何子 Embed）
2. 若父 Session 回复 rejected 或 negotiation_response 超时：
   └─ 立即恢复父 Session 状态；所有子 Embed 视图与连接保持 100% 完好。
3. 若父 Session 回复 accepted（或进入兼容降级）：
   └─ Host 调用 embedManager.detachAllForParent(parentSessionId, { graceMs: 0 })：
      ├─ 对 attach（复用既有会话）子会话：仅撤销父侧视图引用，子会话继续独立运行（或无其他客户端时转 detached）。
      └─ 对 ephemeral_spawn（父独占临时）子会话：调用 closeSessionForEmbed(childId, "embed_parent_cleanup")
         走统一协商退出：
         ├─ 子会话接受退出（含 Open App 自动 Hot Exit 暂存草稿）→ 子会话优雅退出，status="finished"。
         └─ 子会话拒绝退出或超时 → 绝不强杀！将子会话提升为 managed + detached，
            保留在 System Console Sessions 列表中供用户后续处理。
4. 等待父进程退出并完成 runs.finish。
```

##### 场景 B：嵌入式子 Session 收到协商退出通知（如用户在 Console 列表直接关闭正被嵌入的子会话）

```text
1. Host 向子 Session 发送 ShutdownRequestFrame（此时不调用 revokeAllForChild）
2. 若子 Session 回复 rejected 或 negotiation_response 超时：
   └─ 子会话恢复 active；父 Session 内的 EmbeddedSessionFrame 保持完全可交互，不中断用户编辑。
3. 若子 Session 回复 accepted（或进入兼容降级）：
   └─ Host 调用 embedManager.revokeAllForChild(childSessionId, "closing")，
      经事件流通知父侧 EmbeddedSessionFrame 优雅卸载 iframe，随后等待子进程退出。
```

#### 2.3 `daemon-embed-session.ts` 与 `EmbeddedSessionFrame.tsx` 去耦合改造

现有代码存在两处与 AC-01 冲突的遗留耦合：

- `apps/cli/src/daemon-embed-session.ts`（第 1861–1915 行）：当
  `dirtyPolicy === "save"` 时，Daemon 直接越界调用子会话的 `save` / `open_save`
  MCP 工具。
- `bundles/system-console/src/shared/EmbeddedSessionFrame.tsx`：当关闭脏态临时嵌入面板时，由 Console 弹出「保存并关闭 / 丢弃修改并关闭 / 保留在后台」工具条。

**改造方案**：

1. **协议层（`packages/mcp-apps-sdk/src/embedded-session-types.ts`、`apps/cli/src/daemon-embed-session.ts`
   &
   `bundles/system-console/src/server/app.ts`）——明确的有意破坏性去耦合迁移**：
   - 为满足 AC-01「控制面零 App 业务耦合」要求，从 `EmbedDetachDirtyPolicy`
     中**有意移除** `"save"` 与 `"discard"`
     两个业务耦合枚举值（**这是一项明确的控制面破坏性契约迁移，不保留对
     `"save"`/`"discard"` 的静默向后兼容**）：
     - 新类型收敛为
       `export type EmbedDetachDirtyPolicy = "negotiate-close" | "keep-detached";`
     - 默认策略变更为
       `"negotiate-close"`（对临时子会话触发统一协商退出）；`"keep-detached"`
       语义保持原样不变以兼容既有调用方。
     - 仍发送 `"save"` 或 `"discard"` 的旧调用方将统一收到 `VALIDATION_ERROR`
       及迁移提示（请改用 `"negotiate-close"` 由子 App 自主收尾，或
       `"keep-detached"` 保留在后台）。
   - 彻底删除 `daemon-embed-session.ts` 中调用子会话 `save` / `open_save`
     工具的越界代码。
   - `executeEphemeralCleanup` 在 `dirtyPolicy === "negotiate-close"` 时直接调用
     `closeSessionForEmbed(childSessionId, "embed_parent_cleanup")`：
     - 若返回 `exited_gracefully` → 返回 `{ kind: "closed" }`；
     - 若返回 `rejected` 或 `timed_out` → 自动提升为 `managed` +
       `detached`，返回
       `{ kind: "kept-dirty-detached", reason }`（零数据丢失，零静默强杀）。
2. **UI 层（`EmbeddedSessionFrame.tsx`）**：
   - 关闭复用/附着面板（`attach`）：直接
     `embedDetach`，不终止原会话（原行为不变）。
   - 关闭临时嵌入面板（`ephemeral_spawn`）：不再弹出 Console 代管的「保存并关闭 / 丢弃修改」业务条；直接调用
     `embedDetach({ embedId, dirtyPolicy: "negotiate-close", graceMs: 0 })`
     由子 App 自身按协商退出策略收尾（如 `open-note` 自动 Hot
     Exit 暂存草稿并退出），同时面板头部仍提供「在后台保持运行（分离）」按钮（`dirtyPolicy: "keep-detached"`）。若子 App 拒绝退出，展示子 App 的拒绝原因并提示「会话已转为后台运行，可在会话列表中继续处理」。

---

### 补充问题 3：仓内内置 App、示例 App 与项目模板接入清单

> 调研问题：仓内内置 App、示例 App 与项目模板接入清单：`open-note`、`system-console`、`swarm-explorer`、`template-viewer`、`testcase-viewer`、`hub-ui`
> 及 `templates/{open-app,mcp-app,web-app}`
> 各自需要如何适配新协议并保持 SDK 导出兼容？

经逐文件核查，全仓接入清单与 SDK 导出兼容性如下：

| 目标包 / 应用 / 模板          | 当前启动方式                                                                                              | 接入方式                                                                                                                                                                                                                                                                                       | 改动量           | 导出兼容说明                                                                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`packages/app-sdk`**        | Layer 0 ABI 协议包                                                                                        | 新增 `ShutdownRequest`、含二阶段 `finalize` 的 `ShutdownDecision`、`ShutdownRequestHandler`、`IpabShutdownNegotiationExtension`、`hasShutdownNegotiation`、`registerShutdownHandler` 及 `protocol.ts` 三类帧（`ShutdownRequestFrame` / `ShutdownCancelFrame` / `ShutdownResponseFrame`）与守卫 | 中               | 纯增量导出，`IPAB_ABI_VERSION` 保持 `1`，`legacy-adapter.ts` ABI 0 上下文无破坏性变更                                                                                                                                       |
| **`packages/mcp-apps-sdk`**   | Layer 1 MCP Apps 框架                                                                                     | `startMcpApp` 以二阶段 `finalize()` 自动接线 `registerShutdownHandler`（校验 `signal.aborted`），`StartMcpAppOptions` 新增可选 `onShutdownRequest`；`embedded-session-types.ts` 将 `EmbedDetachDirtyPolicy` 收敛为 `"negotiate-close" \| "keep-detached"`                                      | 小               | `defineMcpApp` / `createMcpAppServer` / `startMcpApp` 纯增量向后兼容；**`EmbedDetachDirtyPolicy` 移除 `"save"`/`"discard"` 为按 AC-01 要求的有意破坏性控制面去耦合变更**（`"keep-detached"` 保持兼容）                      |
| **`packages/open-sdk`**       | Layer 2 Open 文档框架                                                                                     | `session.ts` 新增队列原子 `negotiateShutdown()`（保留未决 `pendingDraft`，校验 `signal.aborted`）；`runOpenLifecycle` 以二阶段 `finalize()` 接线 `registerShutdownHandler` 并协调 `active.closed` 与响应帧刷盘；`RunEditorOptions` & `RunViewerOptions` 新增可选 `onShutdownRequest`           | 中               | `.`、`./editor`、`./viewer` 增量导出 `ShutdownRequest`/`ShutdownDecision`/`OpenSessionShutdownResult` 关联类型；既有 `close`、`session_suspend`、`restore_draft`、`discard_draft` MCP 工具与 `OpenSession` 方法签名保持兼容 |
| **`packages/web-app-sdk`**    | Layer 1 本地 Web App 框架                                                                                 | `runWebApp` 在解析 `IpabAppContext` 时，若 `hasShutdownNegotiation(rawContext)` 则以二阶段 `finalize()` 自动注册处理器（先检 `!request.signal.aborted` 再调用已有 `drain()` 排空 `/call` 并关闭 HTTP Server），支持可选 `options.onShutdownRequest`                                            | 小               | 纯增量选项，旧 `WebAppContext` 仅含 `{ appCid, readFile }` 时自动跳过，零破坏                                                                                                                                               |
| **`bundles/open-note`**       | `runEditor({ editor: noteEditor })`                                                                       | **经 `@ipab/open-sdk` 自动继承**完整协商退出（干净关闭 / 脏态自动 Hot Exit 暂存草稿 / 失败拒绝），业务代码零侵入；补充端到端脏态关闭集成测试                                                                                                                                                   | 极小（仅测试）   | 无导出变更                                                                                                                                                                                                                  |
| **`bundles/template-viewer`** | `runViewer({ viewer: templateViewer })`                                                                   | **经 `@ipab/open-sdk` 自动继承**只读 Viewer 优雅关闭                                                                                                                                                                                                                                           | 极小（验证测试） | 无导出变更                                                                                                                                                                                                                  |
| **`bundles/testcase-viewer`** | `runViewer({ viewer: testcaseViewer })`                                                                   | **经 `@ipab/open-sdk` 自动继承**只读 Viewer 优雅关闭                                                                                                                                                                                                                                           | 极小（验证测试） | 无导出变更                                                                                                                                                                                                                  |
| **`bundles/system-console`**  | 手动 `createMcpAppServer` + `openChannel`（`src/server/app.ts` 第 1020 行）                               | **显式接入**：在 `startSystemConsole` 中以二阶段 `finalize()` 注册 `registerShutdownHandler(context, ...)`（校验 `!request.signal.aborted` 后触发 `finish()` 优雅关闭 MCP Server 与通道；Console UI 内自关保护 `isSelf` 仍不变）；前端与后端完成去耦合与四态 UI                                | 大（核心改造）   | 内部控制面工具 schema 有意移除 `save`/`discard`（含 `console_embed_detach` 的 `dirtyPolicy`）                                                                                                                               |
| **`bundles/swarm-explorer`**  | 手动 `createMcpAppServer` + `openChannel`（`src/server/app.ts` 第 240 行）                                | **显式接入**：在 `serveExplorer` 中以二阶段 `finalize()` 注册 `registerShutdownHandler(context, ...)`（校验 `!request.signal.aborted` 后中止在途只读 `requests` 并触发 `finish()` 释放 MCP Server 与通道）                                                                                     | 小               | 无导出变更                                                                                                                                                                                                                  |
| **`bundles/hub-ui`**          | `ipab hub ui` 纯静态前端资源（经检查 `package.json` 不依赖 `@ipab/app-sdk`，不运行为 Daemon App Session） | **不适用（无需改动）**                                                                                                                                                                                                                                                                         | 无               | 无                                                                                                                                                                                                                          |
| **`templates/open-app`**      | `runEditor({ editor: documentEditor })`                                                                   | **经 `@ipab/open-sdk` 自动继承**；模板代码与 README 补充 `onShutdownRequest` 可选扩展注释                                                                                                                                                                                                      | 极小             | 无                                                                                                                                                                                                                          |
| **`templates/mcp-app`**       | `startMcpApp({ mcpApp })`                                                                                 | **经 `@ipab/mcp-apps-sdk` 自动继承**；模板代码与 README 补充 `onShutdownRequest` 可选扩展注释                                                                                                                                                                                                  | 极小             | 无                                                                                                                                                                                                                          |
| **`templates/web-app`**       | `runWebApp({ frontendRoot, handlers })`                                                                   | **经 `@ipab/web-app-sdk` 自动继承**（Windows/POSIX 均实现 HTTP 排空优雅退出）                                                                                                                                                                                                                  | 极小             | 无                                                                                                                                                                                                                          |

---

### 补充问题 4：跨平台（Windows / Linux / macOS）进程退出与回收行为

> 调研问题：跨平台（Windows / Linux /
> macOS）进程退出与回收行为：在 Windows 缺乏 POSIX `SIGTERM`
> 语义的前提下，基于 IPC 的协商退出与 Force
> Kill 进程树回收（`killProcessTree`）如何保证跨平台一致且不遗留僵尸进程或文件锁？

#### 4.1 为什么 Windows 上必须以 IPC 替代 `SIGTERM`

在 Node.js（libuv）的 Windows 实现中，`child.kill("SIGTERM")`
**不会投递任何可捕获信号**，而是直接调用 Win32
`TerminateProcess(handle, 1)`，效果等同于 `SIGKILL`：

- 子进程 JS 事件循环瞬间中断，`process.on("SIGTERM")` 回调永远不会执行；
- `open-sdk` 无法保存草稿或调用 `submitBundleResult`，`web-app-sdk`
  无法排空 HTTP 回复；
- 已打开的日志文件句柄、SQLite WAL 锁或临时目录句柄可能短暂滞留引发 `EBUSY` /
  `EPERM`。

**基于 Layer 0 Node IPC（`stdio: [..., "ipc"]`）的协商退出彻底消除平台差异**：

- Windows 底层使用命名管道（Named Pipe），Linux/macOS 使用 Unix Domain
  Socketpair，三端均提供可靠、有序、可捕获的 JS 消息投递；
- 协商接受后，子进程在 JS 层有序完成草稿落盘、通道排空、HTTP/MCP Server 关闭与
  `port.unref()`，三端均以 `code === 0, signal === null` 正常退出。

#### 4.2 进程生命周期回收与防僵尸 / 防文件锁纪律

1. **监听 `"close"` 而非仅监听 `"exit"`**：
   - `startInProcessManagedApp` 与 `runPreparedApp` 均统一在
     `child.once("close", ...)` 触发 `finalize()`（确保 `stdout` / `stderr` /
     `ipc` 全部 stdio 管道已彻底关闭），随后 `await logChain`（刷完 `stdout.log`
     / `stderr.log`）→ `await contextServer.close()` →
     `runHost.finishRun()`（安全删除
     `runtime/<runId>/app.cjs`）。在 Windows 上，只有等进程完全终止且管道关闭后解除临时文件，才不会出现
     `EBUSY` 删除失败。
2. **明确分离协商退出与 Force Kill 进程树回收**：
   - **协商退出与兼容降级路径（`requestShutdown` /
     `fallbackCloseChannel`）**：**Windows 与 POSIX 均严禁对未注册处理器的无通道旧 App 盲发
     `SIGTERM`**（Windows 上 `child.kill("SIGTERM")` 等同 `TerminateProcess`
     强杀；POSIX 上对未知状态化旧进程盲发 `SIGTERM`
     亦可能丢数据），且严禁在任何平台设置自动 `SIGKILL` 定时器；仅对未激活
     `open-session` 的纯无状态存量 MCP App 允许通过关闭 `ipab.mcp`
     触发降级退出。
   - **显式 Force Kill 路径（`killSession` → `killProcessTree`）**：
     - **Windows**：`taskkill.exe /PID <pid> /T /F`（`windowsHide: true`,
       `timeout: 3000ms`）递归终止整个进程树（含可能由 App 派生的孙进程）；若
       `taskkill` 失败或进程仍存活则降级 `process.kill(pid, "SIGKILL")` +
       `child.kill("SIGKILL")`。
     - **Linux / macOS**：`killProcessTree` 优先 `process.kill(-pid, "SIGKILL")`
       清理进程组，若子进程未独立建组（返回 `ESRCH` / `EPERM`）则安全降级
       `process.kill(pid, "SIGKILL")` + `child.kill("SIGKILL")`。同时注意：当前
       `spawn` 未启用 `detached: true`
       是有意避免 Daemon 崩溃时孤儿进程脱离控制台生命周期，本轮保持现有
       `killProcessTree` 的 `pgroup → pid` 稳定行为。
   - **诚实进程存活核验**：`killSession()` 执行完毕后必须以
     `isProcessAlive(pid)`（`process.kill(pid, 0)`，`EPERM` 视为存活，`ESRCH`
     视为已退出）复核结果；若进程仍存活，严禁伪造 `signal: "SIGKILL"` 或
     `processExited: true`，`CloseOperationRecord` 与 `killSession`
     结果必须如实报告 `status: "uncertain"`, `processExited: false`。

---

### 补充问题 5：Web UI 与 MCP Apps 双入口的结果展示与无障碍体验

> 调研问题：Web UI 与 MCP
> Apps 双入口的结果展示与无障碍体验：Console 前端如何清晰呈现四态结果（含 App 拒绝原因与超时后的回到 App
> / 重试 / 显式 Force Kill 引导），并保持不抢焦点、`Escape`
> 取消、焦点恢复与窄屏可用？

#### 5.1 双入口共用组件与操作入口收敛

Web UI（Browser Host）与 VS Code MCP Apps 均渲染
`bundles/system-console/src/shared/` 下的同一套 React 组件（`ConsoleApp` /
`SessionInspector` / `CloseConfirmDialog`）：

1. **运行中非自身会话操作区**：
   - 常规操作组（`data-testid="session-actions-normal"`）：**Logs**（若有
     `runId`）+ **关闭**（`action: "close"`, `btn-primary`,
     `data-testid="session-close-trigger"`）。
   - 分隔线下方「强制与清理」组（`data-testid="session-actions-force-cleanup"`）：**强制终止**（`action: "kill"`,
     `btn-danger`）。
   - **不再出现**「先保存再关闭」「放弃草稿关闭」按钮，也不再弹出脏态三路选择弹窗。
2. **二次确认弹窗（`CloseConfirmDialog`）**：
   - `action === "close"`：标题「确认：关闭会话（协商退出）」，清晰说明「将向应用发送预先退出通知，由应用自行决定如何安全收尾（例如暂存本机草稿或拒绝关闭）；绝不自动发布，也不会在失败或超时时自动强杀」。
   - `action === "kill"`：红色警告样式「确认：强制终止会话」，提示「将直接终止底层进程树，未保存改动可能丢失；此前已保存内容不受影响」，移除旧的「改用先保存再关闭」文案。
   - `action === "remove"` / `"remove-with-output"`：100% 保留既有
     `OutputGuardAssessment`
     守卫告警、阻断引用列表与「改用仅移除记录」一键切换按钮。

#### 5.2 四态结果面板（`session-close-result-panel`）精确交互设计

将结果面板的三行事实更新为：**协商结果**（`data-testid="close-fact-negotiation"`）、**进程退出**（`data-testid="close-fact-process"`）、**记录与输出清理**（仅
`remove*`/`cleanup` 操作显示或简显为「未请求清理」）：

| 四态结果                                  | 顶部徽章              | 协商结果行展示                                                                                                                                                                                      | 进程退出行展示                          | 引导操作按钮                                                                                                                                                                                                                          |
| ----------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 已优雅退出 (`exited_gracefully`)**   | 绿色 `已完成`         | 绿色 `已优雅退出`；若存在 `negotiation.appReason`（如「已暂存本机恢复草稿并安全退出」）直接内联展示；若存在非空 `outputCid` 附短 CID 与复制链接；若 `usedLegacyFallback` 附轻量说明「兼容模式关闭」 | 绿色 `已确认进程退出`（`exit=0`）       | 无需额外补救按钮（列表自动刷新为终态）                                                                                                                                                                                                |
| **2. App 拒绝 (`rejected`)**              | 琥珀色 `应用拒绝退出` | 琥珀色 `应用拒绝退出` + 醒目展示 `negotiation.appReason`（及可选 `appCode`），并明确声明「会话仍在运行，未丢失数据、未强杀」                                                                        | 中性 `进程仍在运行`                     | 1. **回到应用**（展开/滚动聚焦到内嵌实时视图，若已收起则展开）<br>2. **重试关闭**（发起新一轮 `closePreview("close")`）<br>3. **强制终止**（危险按钮，显式进入 `closePreview("kill")`）                                               |
| **3. 等待退出超时 (`timed_out`)**         | 琥珀色 `等待退出超时` | 琥珀色 `等待退出超时（未强杀）`：根据 `timeoutPhase` 明确区分「应用未在宽限期内响应协商请求」或「应用已接受关闭，但进程未在宽限期内退出」，并明确声明「宿主未自动升级为强制终止」                   | 琥珀色 `退出未确认（进程可能仍在运行）` | 1. **刷新核验状态**（`onVerifyStatus`）<br>2. **回到应用**（仅 `negotiation_response` 超时且会话已恢复可交互时）<br>3. **重试关闭**（仅 `close` 在 `allowedCloseActions` 中时）<br>4. **强制终止**（显式进入 `closePreview("kill")`） |
| **4. 进程异常退出 (`exited_abnormally`)** | 红色 `进程异常退出`   | 红色 `进程异常退出`：展示 `exitCode`、`signal` 与 `error` 详情，绝不伪造正常退出                                                                                                                    | 红色 `进程异常终止`                     | **查看日志（Logs）**（若有 `runId`）                                                                                                                                                                                                  |

#### 5.3 无障碍（A11y）、焦点纪律与窄屏适配

1. **绝不抢焦点**：
   - 保持 `ConsoleApp.tsx` 现有的 `windowBlurredRef` + `document.hasFocus()`
     守卫：后台 3s 轮询刷新与失焦的 VS Code MCP Apps iframe 绝不调用 `.focus()`
     抢夺编辑器焦点。
   - 结果面板使用 `role="status"`（`rejected` / `exited_gracefully`）与
     `role="alert"`（`exited_abnormally` / `timed_out`
     / 守卫阻断），由屏幕阅读器自然播报而不强移焦点。
2. **安全默认焦点与 `Escape` 取消**：
   - `CloseConfirmDialog` 挂载时默认聚焦 **取消**
     按钮（`cancelBtnRef`），防止误敲回车直接触发终结操作。
   - 按 `Escape`（捕获阶段
     `window.addEventListener("keydown", ..., true)`）立即关闭确认弹窗并阻止冒泡；若处于窄屏抽屉模式且弹窗已打开，`closeModalOpen`
     守卫确保 `Escape` 只关弹窗而不连带关闭整个详情抽屉。
   - 弹窗关闭或提交完成后，经 `restoreFocusAfterModal()`
     将焦点精确恢复到原触发按钮（`lastActionTriggerRef`）；若触发按钮因会话进入终态已卸载，按既定降级链恢复至列表选中项或刷新按钮。
3. **窄屏（≤ 480px / VS Code 侧栏）可用性**：
   - `CloseConfirmDialog` 卡片约束
     `max-height: calc(100vh - 32px); overflow-y: auto;`，操作按钮栏使用
     `flex-wrap: wrap` 且按钮最小高度 ≥ 32px，避免溢出裁切。
   - App 返回的 `appReason` 限制 ≤ 1024 字符并在 CSS 中启用
     `overflow-wrap: anywhere; word-break: break-word;`，杜绝超长拒绝原因或 CID 撑破窄栏布局。
