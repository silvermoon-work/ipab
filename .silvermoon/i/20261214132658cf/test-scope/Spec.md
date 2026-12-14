# 测试范围：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> **Idea ID**：`20261214132658cf`（`graceful-shutdown-negotiation`）
>
> **验收基准**：[需求规格](../requirements/Spec.md)（`AC-01`–`AC-06`）、[核心技术规格](../technical-spec/Spec.md)（问题 1–6）与[补充技术规格](../technical-spec/Supplemental.md)（补充问题 1–5）。

## 实现测试（自动化）

- **Layer 0 协议契约与 IPC 运行时（`packages/app-sdk` / `apps/cli`）**
  - **线协议帧校验与 SDK 能力助手（`packages/app-sdk`）**
    - `TC-01`（三类协商控制帧守卫与边界约束）：验证
      `ShutdownRequestFrame`、`ShutdownCancelFrame`、`ShutdownResponseFrame`
      的类型守卫、合法 `requestId`/`graceMs`/`reason`/`decision` 校验及
      `reason`/`code` 长度与字符集截断边界。
    - `TC-02`（`hasShutdownNegotiation`、`registerShutdownHandler` 与 ABI
      0 兼容）：验证支持 `"shutdown-negotiation"`
      能力时的探测与幂等注销，以及旧 Host 与 ABI 0 适配器返回 `false`
      并提供安全空操作注销函数。
  - **子进程二阶段 LIFO 调度、取消栅栏与刷盘保护（`apps/cli` — `context.ts`）**
    - `TC-03`（零处理器快速回传 `unhandled` 与并发 `requestId`
      保护）：验证未注册处理器时立即回传 `decision: "unhandled"`，重复同
      `requestId` 静默忽略，协商进行中到达新 `requestId` 返回
      `SHUTDOWN_IN_PROGRESS` 拒绝。
    - `TC-04`（二阶段 LIFO `finalize()`
      否决短路与错误回滚）：验证多处理器按 LIFO 执行 Phase
      A 否决检查，任一拒绝或抛错（`HANDLER_ERROR`）时跳过全部 `finalize()`
      保持资源完好，以及 Phase B `finalize()` 抛错时回传 `FINALIZE_FAILED`
      拒绝。
    - `TC-05`（`ShutdownCancelFrame` 中止栅栏与 `activeShutdownCount`
      引用保护）：验证收到匹配 `ShutdownCancelFrame` 时中止 `request.signal`
      并抑制迟到响应，以及 `activeShutdownCount` 在 `port.send`
      刷盘回调完成前阻止 `maybeUnrefPort()` 避免提前退出丢帧。
  - **宿主侧三大 IPC 分发器路由（`ipc.ts` / `cli-daemon.ts` /
    `daemon-session-registry.ts`）**
    - `TC-06`（三大 Host IPC 分发器统一拦截与握手能力探测）：验证
      `ContextServer.receive`、`runPreparedApp`（CLI-origin）与
      `startInProcessManagedApp` 降级分发器均优先路由
      `ShutdownResponseFrame`、记录 `handshake.clientCapabilities`、下发
      `ShutdownCancelFrame` 并丢弃过期 `requestId` 回复。
- **Layer 1 & 2 框架 SDK 协商退出（`packages/open-sdk` / `packages/mcp-apps-sdk`
  / `packages/web-app-sdk`）**
  - **`@ipab/open-sdk` 队列原子收尾与 Hot Exit 草稿策略**
    - `TC-07`（只读 Viewer、干净态 Editor 优雅关闭与未决 `pendingDraft`
      保留）：验证只读 Viewer 提交 `inputCid`、干净态 Editor 提交最近
      `confirmedCid` 返回 `CLEAN_CLOSE`，且协商退出绝不静默调用 `clearOpenDraft`
      删除既有未决 `pendingDraft`。
    - `TC-08`（脏态 Editor Hot Exit 本机草稿暂存与 `confirmedCid`
      不变量）：验证脏态 Editor 在 `saveOpenDraft` 与 `codec.save`
      可用时暂存本机恢复草稿并返回 `DRAFT_SUSPENDED`，最终 `outputCid` 严格等于
      `confirmedCid`（绝不为 `draftCid`）且不触发业务 `save()`
      或远端写回／发布。
    - `TC-09`（草稿暂存缺失或失败时的安全拒绝与状态回滚）：验证脏态下缺少
      `saveOpenDraft`/`codec.save` 返回
      `UNSAVED_CHANGES`，以及派生或落盘失败时回滚会话状态至 `"open"` 并返回
      `DRAFT_SAVE_FAILED`，均不调用 `submit()` 且不丢失编辑内容。
    - `TC-10`（`negotiateShutdown()` 与并发 `apply`/`save` 队列串行化）：验证
      `negotiateShutdown()` 通过 `enqueue()` 串行消除与并发 `apply()`/`save()`
      的 TOCTOU 竞态，按线性化后最新脏态决定干净提交或 Hot Exit 暂存（含
      `save()` CAS 冲突保留旧 `confirmedCid`）。
    - `TC-11`（自定义 `onShutdownRequest` 否决、`signal.aborted`
      栅栏与退场刷盘顺序）：验证自定义 `onShutdownRequest`
      拒绝时不触发拆卸，提交与关闭前遵守 `request.signal.aborted`
      取消回滚，并在响应帧刷盘后再排空关闭 `ipab.mcp` 通道以退出码 `0` 退出。
  - **`@ipab/mcp-apps-sdk` 与 `@ipab/web-app-sdk` 自动接线**
    - `TC-12`（`@ipab/mcp-apps-sdk` 二阶段接线与 `EmbedDetachDirtyPolicy`
      去耦合）：验证 `startMcpApp` 以 `finalize()` 复检 `signal.aborted`
      后排空关闭 `McpServer` 与通道、支持自定义 `onShutdownRequest`
      否决与退出注销，并验证 `EmbedDetachDirtyPolicy` 仅包含 `"negotiate-close"`
      与 `"keep-detached"`。
    - `TC-13`（`@ipab/web-app-sdk` HTTP 排空退出与旧上下文兼容）：验证
      `runWebApp` 在具备协商能力时以 `finalize()` 复检 `signal.aborted` 后调用
      `drain()` 排空在途 `/call` 请求并关闭 HTTP Server、支持自定义
      `onShutdownRequest` 否决，且对旧 `WebAppContext` 安全跳过。
- **Daemon `SessionRegistry` 协商引擎与多关闭入口（`apps/cli`）**
  - **四态状态机、防静默强杀与并发竞态防护**
    - `TC-14`（四态结果映射与绝不静默升级 Force Kill）：验证
      `requestGracefulShutdown()` 精确区分
      `exited_gracefully`、`rejected`、`timed_out`（含 `negotiation_response` 与
      `process_exit` 两阶段）与
      `exited_abnormally`，且任何拒绝或超时绝不触发隐式 `SIGKILL`/`taskkill`。
    - `TC-15`（延迟拆卸 Embed／通道与移除盲目
      `clearOpenDraftForRun`）：验证仅在收到
      `accepted`（或确认安全通道降级）后才撤销子 Embed、分离父 Embed 与关闭下游通道（拒绝或响应超时后视图与通道保持完好），且收尾不再盲目清空草稿。
    - `TC-16`（`settledExit` 原子晚到交接、单飞去重与协商中途主动退出）：验证
      `closingPromise` 超时清理时同步核查 `settledExit` 消除永久 `closing`
      卡死，重复关闭单飞合并共享结果，协商中途子进程正常退出直判
      `exited_gracefully`，以及对终态 `finished` 重复关闭幂等返回。
    - `TC-17`（`killSession`
      抢占协商、跨平台进程树回收与存活诚实核验）：验证显式 `killSession()`
      立即发送 `ShutdownCancelFrame` 抢占在途协商、等待 `close`
      刷盘后清理运行目录，并在 `killProcessTree` 后实测
      `isProcessAlive(pid)`——仍存活时诚实返回
      `status: "uncertain"`、`processExited: false`。
  - **多入口统一关闭语义（Daemon 关停、空闲回收、Embed、CLI、MCP、Browser
    Host）**
    - `TC-18`（`Daemon shutdown` HTTP 409 延缓关停与 `force: true`
      覆盖）：验证默认优雅关停在 6s 联合预算内并行协商并复用在途
      `closingPromise`，遇任意会话拒绝或超时返回 HTTP
      409（`DAEMON_SHUTDOWN_REJECTED`）保持 Daemon 与会话存活，而
      `force: true`（`ipab daemon stop --force`）或 OS 信号尽力协商后继续关停。
    - `TC-19`（`detached` 空闲超时退避与 `embed_parent_cleanup`
      拒绝提升托管）：验证 `idle_timeout` 被拒后保持 `detached`
      并以 ≥60s 完整周期重新调度避免死循环；`embed_parent_cleanup`
      遇临时子会话拒绝或超时绝不强杀并提升为 `managed` + `detached`，同时拒绝旧
      `dirtyPolicy` `"save"`/`"discard"` 返回 `VALIDATION_ERROR`。
    - `TC-20`（CLI `ipab session close`、MCP `session_close` 与 Browser Host
      `/close` 语义对齐）：验证三入口统一委托
      `requestGracefulShutdown("user_close")`
      并如实输出四态结果与错误码，同时对显式传入旧 `--save`/`--discard` 或
      `save: true` 返回迁移 `VALIDATION_ERROR` 而不代调业务保存。
  - **存量 App 分类兼容降级与 CLI-origin 协商闭环**
    - `TC-21`（启动期 `starting`
      保护与存量 Open／MCP／非 MCP 分类安全降级）：验证 `starting` 会话先等
      `ready` 超时返回 `rejected`（`APP_STARTING`），已激活 `open-session`
      的未注册存量 App 严禁断通道直接 `rejected`，无 `open-session` 的存量 MCP
      App 经关 `ipab.mcp` 降级，无通道存量 App 在 Windows 与 POSIX 均严禁盲发
      `SIGTERM`/`SIGKILL` 并诚实返回 `timed_out`。
    - `TC-22`（CLI-origin 能力校验、心跳 `shutdownAck`
      与权威退出证据对账）：验证声明 `"shutdown-negotiation"`
      的 CLI 会话经心跳双向传递请求／取消与 `shutdownAck` 并按 `unregister` 权威
      `exitCode`/`signal`/`cancelled` 判定四态（无 2s 自动
      `SIGKILL`），旧版未声明能力 CLI 返回
      `LEGACY_CLI_UNSUPPORTED`，心跳失联核验 PID 且不强杀。
- **System Console 控制面与前后端 UI（`apps/cli` — `SystemConsoleHost` /
  `bundles/system-console`）**
  - **控制面动作收敛、`controlVersion` 与既有安全守卫**
    - `TC-23`（`allowedCloseActions` 纯 OS 级矩阵、自关保护、未知 PID `cleanup`
      与 `OutputGuard`）：验证 `ConsoleCloseAction` 移除 `save`/`discard` 且与
      `mode`/`readOnly`/`dirty` 零耦合，运行中非自身统一仅开放
      `["close", "kill"]`、自身恒为 `[]`，并完整保留未知 PID 拒绝 `cleanup`
      守卫与 `remove`/`remove-with-output` 输出防误删守卫。
    - `TC-24`（`controlVersion` OS 级不变量、操作落盘与服务端工具 Schema）：验证
      `computeControlVersion` 移出业务脏态字段后不因无害 revision 上报误报
      `CONSOLE_STALE_TARGET` 仍拦截真实控制漂移，`CloseOperationRecord` 持久化
      `negotiation` 四态并兼容旧 SQLite 记录，服务端工具 Schema 拒绝
      `save`/`discard`。
  - **前端操作区、四态结果面板、嵌入框架与无障碍适配**
    - `TC-25`（运行中操作区收敛与 `CloseConfirmDialog`
      OS 级确认）：验证运行中非自身会话仅呈现「关闭」与「强制终止」（移除脏态三路弹窗与保存／丢弃文案），`close`/`kill`
      二次确认文案如实说明 OS 边界，并保留 `remove`/`remove-with-output`
      守卫阻断切换与过期重预览。
    - `TC-26`（`SessionInspector` 四态结果面板与后续引导动作）：验证结果面板按
      `exited_gracefully`、`rejected`、`timed_out`（区分两超时阶段）与
      `exited_abnormally`
      展示准确徽章、协商与进程退出事实及对应的「回到应用 / 重试关闭 / 刷新核验状态 / 强制终止 / 查看日志」引导按钮。
    - `TC-27`（`EmbeddedSessionFrame`
      协商关闭与后台分离交互）：验证临时嵌入式面板关闭直接发起
      `dirtyPolicy: "negotiate-close"`（无 Console 代管保存／丢弃条）并提供「保留在后台」（`"keep-detached"`），子 App 拒绝退出时展示拒绝原因并提示已转后台，且
      `attach` 面板关闭仅分离不终止原会话。
    - `TC-28`（双入口一致、零抢焦点、`Escape` 恢复焦点与窄屏无溢出）：验证 Web
      UI 与 MCP
      Apps 行为一致，后台轮询与失焦 iframe 不抢焦点，弹窗默认聚焦「取消」、`Escape`
      仅关弹窗不误关窄屏抽屉并恢复焦点，≤480px 窄屏下超长 `appReason`
      正常折行无横向溢出。
- **仓内内置 App 与模板协商退出集成（`bundles/*` / `templates/*`）**
  - **内置可编辑、只读与手动建连 App 接入验证**
    - `TC-29`（`open-note` 脏态／干净态协商退出与草稿恢复）：验证 `open-note`
      存在未保存编辑时经控制面触发关闭不再报 `finish` 工具缺失，由
      `@ipab/open-sdk` 自动 Hot
      Exit 暂存本机草稿并安全退出（`outputCid === confirmedCid`、不自动发布），重新打开可恢复草稿。
    - `TC-30`（内置只读 Viewer、手动建连 App 与项目模板协商退出）：验证
      `template-viewer`、`testcase-viewer` 经 `@ipab/open-sdk`
      自动优雅关闭，`system-console` 与
      `swarm-explorer`（含中止在途只读请求）经显式 `finalize()`
      处理器优雅退出，且 `templates/{open-app,mcp-app,web-app}`
      模板正确继承 SDK 协商退出能力。

## 部署测试（端到端／手工）

- **仓库门禁与本机真实 Daemon 部署**
  - **全量检查与内置 Bundle 切换**
    - `TC-31`（全量质量门禁 `pnpm check` 与本机内置 Bundle／Daemon 刷新）：验证
      `pnpm check` 全量通过，重建内置 `app.console.car` 等产物、注入 `local`
      Swarm 并重启切换本机真实 Daemon。
- **本机 Daemon + VS Code MCP Apps／Browser Web UI 端到端实机验收**
  - **Open Editor App 脏态安全收尾闭环**
    - `TC-32`（`open-note` 脏态协商关闭 Hot
      Exit 与草稿恢复实测）：在真实本机 Daemon + VS Code MCP Apps 与 Browser Web
      UI 中编辑 `open-note` 不保存并通过 Console 关闭，验证无 `finish`
      错误、展示 `DRAFT_SUSPENDED`
      优雅退出摘要、未写回／未发布远端，且重开后可恢复未保存草稿。
  - **全类型 App 一致入口与自关保护**
    - `TC-33`（只读 Viewer、独立 `exec`／Web
      App 关闭与 Console 自关保护实测）：在真实环境中通过 Console 验证只读 Viewer 与独立
      `exec`／Web App 均遵循统一「关闭 / 强制终止」流程，且 System
      Console 自身会话禁用破坏性关闭操作。
  - **嵌入式子 Session 协作实测**
    - `TC-34`（嵌入式子 Session 协商关闭与后台分离实测）：实测在父会话内关闭临时嵌入式子面板走
      `negotiate-close`
      自主收尾、使用「保留在后台」分离运行，以及子会话拒绝退出时自动转为后台托管列表项。
  - **拒绝、超时与显式 Force Kill 诚实反馈闭环**
    - `TC-35`（App 拒绝、超时不强杀与显式 Force
      Kill 实测）：实测触发 App 拒绝退出与无响应超时场景，确认 Host 绝不静默强杀、Console 四态结果面板如实呈现拒绝原因与超时阶段，并验证「回到应用 / 重试关闭」与显式「强制终止」及后续清理完整闭环。
