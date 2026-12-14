# 核心设计：US-07 安全结束工作

> **Idea ID**：`202612140815732f`（`console-us07-safe-close-and-cleanup`）
>
> **状态**：`technical-spec` 核心设计（回应 `research-scope` 中的用户关注问题
> `RQ-01` 至 `RQ-06`），配套补充设计见
> [Supplemental.md](./Supplemental.md)（`RQ-07` 至 `RQ-09`）。
>
> **验收映射**：严格覆盖 [需求规格](../requirements/Spec.md) 的 `AC-1` 至
> `AC-7`。

## 设计总览

本设计在**不改写底层 Save / Close / Hot
Exit 生命周期协议**、**保持既有 16 个内置 MCP 工具与权限边界 100% 向后兼容**、**不新增通用宿主执行面**的前提下，打通 System
Console 中「正常关闭、强制终止、移除记录、移除记录并删除输出」的完整安全收尾闭环：

1. **宿主控制面与会话注册表（`apps/cli`）**：
   - 将 `ConsoleCloseAction`
     从 4 项扩展为 7 项：`"save" | "discard" | "close" | "cleanup" | "kill" | "remove" | "remove-with-output"`；
   - 在 `SystemConsoleHost` 中统一扩展 `session` 查询、`closePreview` 与
     `closeCommit`，使其同时支持**活跃 / 注册表 Session**
     与**纯历史 Run 记录**（按 `sessionId` 或历史 `runId` 解析）；
   - 修复干净态 Open 会话 `close` 的确认输出边界（仅提交已确认结果
     `confirmedCid ?? inputCid`，绝不隐式触发 save 或提交未确认草稿），收紧双层防自关硬拦截（彻底移除旧异步自关路径）；
   - 新增 `kill`、`remove` 与带两阶段防误删守卫（路径存在 /
     CID 一致性 + 跨活跃会话与未删除历史引用检查）的 `remove-with-output`
     执行链路；
   - 扩展 `computeControlVersion` 覆盖脏态、`pendingDraft`、`outputPath` 及
     `local` Swarm 当前路径指向的实际 CID，确保并发漂移或外部覆写均触发
     `CONSOLE_STALE_TARGET`。
2. **协议与服务端适配（`bundles/system-console/src/server/app.ts`、`src/shared/model.ts`）**：
   - 保持 16 个内置 MCP 工具名称与入参结构不变，向后兼容扩展
     `console_close_preview` 的 `action` 枚举与可选 `outputGuard` 字段，扩展
     `CloseOperationRecord` 的可选 `recordRemoved` 与 `outputCleanup` 反馈字段。
3. **前端 UI 与双入口（`bundles/system-console/src/shared/`、`src/web/mcp-view.tsx`）**：
   - 延续 US-01 / US-04 Finder 分栏视觉风格，在 `SessionInspector.tsx`
     与确认弹层中清晰承接脏态三选一、四类收尾与清理动作分组、防误删守卫说明与「改用仅移除记录」快捷切换、三维度诚实结果反馈面板（含
     `uncertain` 核查建议），并保证 Web / MCP Apps 双入口、`Escape`
     取消、焦点恢复与窄屏零横向溢出一致。

---

## 统一类型契约扩展

在 `apps/cli/src/system-console.ts` 与
`bundles/system-console/src/shared/model.ts`
中对齐以下核心类型（所有新增响应字段均为可选或具向后兼容默认值）：

```ts
export type ConsoleCloseAction =
  | "save"
  | "discard"
  | "close"
  | "cleanup"
  | "kill"
  | "remove"
  | "remove-with-output";

export type OutputCleanupStatus =
  "not-requested" | "deleted" | "missing" | "modified" | "protected" | "failed";

export interface OutputGuardAssessment {
  readonly eligible: boolean;
  readonly status: "safe" | "missing" | "modified" | "protected";
  readonly path: string | null;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly reason: string | null;
  readonly blockingRefs: readonly string[];
}

export interface OutputCleanupResult {
  readonly requested: boolean;
  readonly status: OutputCleanupStatus;
  readonly path: string | null;
  readonly reason: string | null;
  readonly blockingRefs?: readonly string[];
}
```

- `ConsoleRunEntry` 与 `SessionDetailResponse["session"]` 追加可选字段：
  - `readonly outputPath?: string | null`（来自 `RunRecord.outputPath`）；
  - `readonly targetKind?: "session" | "history"`（标识目标来自注册表会话还是纯历史
    `RunRecord`）；
  - `readonly outputGuard?: OutputGuardAssessment | null`（当目标存在
    `outputPath` 且处于可清理终态时提供预检结果）。
- `ConsoleClosePreviewResult` 追加可选字段：
  - `readonly outputGuard?: OutputGuardAssessment | null`。
- `CloseOperationRecord` / `CloseOperationResponse` 保留既有全部字段，将
  `action` 扩展为 `ConsoleCloseAction`，并追加可选字段：
  - `readonly recordRemoved?: boolean`；
  - `readonly outputCleanup?: OutputCleanupResult`。

---

## RQ-01：脏态三选一与保存失败语义复用既有 `closeSessionVerified` / Save 协议的精确边界

### 1. 现状核对与缺口

- `apps/cli/src/system-console.ts:2865-2911` 当前 `allowedCloseActions` 对所有
  `session.mode === "open" && !session.readOnly` 的运行中会话无条件返回 `save`
  与 `discard`，未区分脏态与干净态。
- `apps/cli/src/daemon-session-registry.ts:5314-5810` 的
  `closeSessionVerified`：
  - 在 `action === "save"` 时通过
    `downstreamClient.callTool({ name: "finish" })` 触发保存并等待进程退出与
    `exit.outputCid` 确认；通道失败或 `res.isError` 时恢复 `previousStatus`
    并返回 `status: "failed"`, `savedConfirmed: false`,
    `processExited: false`；等待退出超时时绝不强杀，返回 `status: "uncertain"`。
  - **需补齐的精确边界（`daemon-session-registry.ts:5655`）**：当
    `action === "close"` 执行于干净态 `open` 会话时，当前代码仅在
    `mode === "exec"` 取 `exit.outputCid`，对 `open` 赋
    `null`。必须修正为：干净态或只读 `open` 会话执行 `close` 时，**严禁调用下游
    `finish`/`save` 工具**，仅提交已确认结果
    `committedCid = session.confirmedCid ?? session.sdkMetadata?.confirmedCid ?? session.bundleCid ?? null`（若整个会话从未成功
    `save`，即保持原 `inputCid`），绝不隐式改动 Swarm Target 或提交未确认草稿。

### 2. 脏态判定与动作开放矩阵

定义目标会话脏态判定：

```ts
const hasPendingDraft = Boolean(session.pendingDraft);
const isDirty = Boolean(
  session.sdkMetadata?.dirty || session.dirty || hasPendingDraft,
);
```

针对非自身（`!isSelf`）且处于运行中（`starting` / `active` /
`detached`）的会话：

| 会话类型与状态                             | `allowedCloseActions` 中的正常关闭项                      | UI 呈现与语义                                                                                                                               |
| ------------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode === "open" && !readOnly && isDirty`  | `save`（「先保存再关闭」）、`discard`（「放弃草稿关闭」） | 明确呈现「先保存再关闭 / 放弃草稿关闭 / 取消」三选一；`save` 先显式保存并确认成功后再关闭，`discard` 显式丢弃未保存修改与本机草稿           |
| `mode === "open" && !readOnly && !isDirty` | `close`（「正常关闭」）                                   | 干净态不提供多余的 `save`/`discard`；仅提交已确认结果（最近一次 `save` 的 `confirmedCid` 或原 `inputCid`），不触发保存，不改动 Swarm Target |
| `readOnly === true` 或 `mode === "exec"`   | `close`（「正常关闭」）                                   | 优雅关闭只读或 `exec` 会话并核验进程退出，不触发写回                                                                                        |

针对异常且底层进程已退出（`status` 为 `crashed` / `interrupted` / `disconnected`
且 `processAlive !== true`）：保留既有
`cleanup`（「归档残留记录」），并在满足终态条件时开放 `remove` /
`remove-with-output`（见 RQ-03）。

### 3. 保存失败的严格失败边界

选择 `save`（「先保存再关闭」）时，逐类故障的处理语义如下：

1. **通信通道失败 / 下游缺少 `finish` 工具 / Swarm Target CAS 写回冲突**：
   - `downstreamClient.callTool("finish")` 返回 `isError: true`
     或抛出错误（含 CAS 冲突错误消息）时，`closeSessionVerified` 立即将
     `session.status` 恢复为 `previousStatus`、保留 `pendingDraft`
     与内存修改、持久化状态并返回：
     `{ status: "failed", saveRequested: true, savedConfirmed: false, processExited: false, outputCid: null, candidateOutputCid, error: <精确失败原因> }`；
   - **绝不继续关闭进程、绝不隐式降级为
     `discard`、绝不清除草稿、绝不假报成功**。
2. **保存或进程退出等待超时**：
   - 保持 `daemon-session-registry.ts:5548` 安全原则：**绝不自动强杀**，返回
     `{ status: "uncertain", saveRequested: true, savedConfirmed: false, processExited: false, outputCid: null, candidateOutputCid, error: "等待保存确认或进程退出超时，未强制终止进程，请刷新核验会话状态。" }`。
3. **进程异常退出且无已确认输出 CID**：
   - 返回
     `{ status: "failed", saveRequested: true, savedConfirmed: false, processExited: true, outputCid: null, candidateOutputCid, error: <退出码与缺失确认输出说明> }`。

---

## RQ-02：强制终止（`kill`）的适用状态、进程终止链路与输出语义

### 1. 适用状态与 `cleanup` 的边界区分

| 动作                          | 适用目标条件（均要求 `!isSelf`）                                                                                                                                                           | 核心差异                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| **`kill`（强制终止）**        | ① 运行中（`starting` / `active` / `detached`）；② 卡在关闭中（`closing`）；③ 异常但底层进程仍存活（`disconnected` / `crashed` / `interrupted` 且 `pid !== null && processAlive === true`） | 针对仍有存活进程或卡死在关闭中的会话，直接终止进程树 |
| **`cleanup`（归档残留记录）** | `disconnected` / `crashed` / `interrupted` 且底层进程已确认不存活（`processAlive !== true`）                                                                                               | 仅做状态归档，不发进程终止信号                       |

### 2. 宿主注入与执行链路

1. **扩展 `SystemConsolePorts`（`apps/cli/src/system-console.ts`）**：
   ```ts
   readonly killSession?: (sessionId: string) => Promise<SessionKillResult>;
   ```
   在 `apps/cli/src/daemon-api.ts:878` 构造 `SystemConsoleHost` 时注入
   `killSession: (sessionId) => this.sessionRegistry.killSession(sessionId)`。
2. **复用
   `DaemonSessionRegistry.killSession`（`apps/cli/src/daemon-session-registry.ts:5816-5882`）**：
   - 关闭通道订阅与 `downstreamClient`；
   - 通过 `managedApp.kill("Killed by user.")` 或 `killProcessTree(session.pid)`
     强制终止进程树；
   - 若绑定 `runId`，调用
     `runHost.cancelRun(runId, { exitCode: 137, reason: "Killed by user." })`；
   - 将会话状态置为 `interrupted`（`reason.code = "user_cancelled"`,
     `signal = "SIGKILL"`），设置 `session.saved = false` 并持久化广播。
3. **`SystemConsoleHost.closeCommit` 对 `action === "kill"` 的核验闭环**：
   - 复核 ticket、`!isSelf` 与 `controlVersion` 后，写入初始
     `CloseOperationRecord`（`status: "closing"`, `saveRequested: false`）；
   - 调用 `ports.killSession(session.sessionId)`；
   - 重新快照 `latest = ports.getSession(session.sessionId)` 核验 `pid` 存活：
     - `latest === null || latest.processAlive !== true`：`status: "completed"`,
       `savedConfirmed: false`, `processExited: true`, `outputCid: null`；
     - `latest.processAlive === true`：进程尚未退出，诚实返回
       `status: "uncertain"`, `savedConfirmed: false`, `processExited: false`,
       `outputCid: null`,
       `error: "已发送强制终止信号，但底层进程仍显示存活，请刷新状态核验。"`；
     - 调用抛错：返回 `status: "failed"`, `savedConfirmed: false`,
       `processExited: false`, `error: message(err)`。

### 3. 输出边界与预览告知

- `kill` **不调用任何 `save`/`finish`
  工具**，**不保存未保存草稿**，**不产出本次正常确认输出**（`outputCid: null`,
  `savedConfirmed: false`），会话状态变为 `interrupted`。
- 此前已通过显式 `save` 成功写回 Swarm Target 的内容不受任何影响（`kill`
  仅终止进程，不修改也不回滚 Swarm Target）。
- `closePreview` 在 `consequence` 与 `warnings`
  中逐条明示上述后果，提醒用户若需保留当前草稿应改用「先保存再关闭」。

---

## RQ-03：移除记录（`rm`）与删输出防误删守卫（`rm --delete-output`）的校验边界与清理范围

### 1. 纯历史 Run 查询与终态开放条件

当前 `apps/cli/src/system-console.ts:2362` 的 `session` 查询仅查找
`ports.getSession(id)`，导致已退出注册表的纯历史 `RunRecord` 无法在详情区获取
`controlVersion` 与清理动作。本设计在 `SystemConsoleHost` 新增统一解析器
`resolveControlTarget(targetId)`：

1. 优先查 `ports.getSession(targetId)`；
2. 若未命中，再查 `ports.getHistoryRun(targetId)`；若命中，映射为只读
   `targetKind: "history"` 的终态目标（`sessionId: run.id`, `runId: run.id`,
   `status`: `succeeded -> "finished"`, `cancelled -> "interrupted"`,
   `failed -> "crashed"`, `pid: null`, `processAlive: false`,
   `outputCid: run.outputCid`, `outputPath: run.outputPath ?? null`）。

**终态清理开放条件（`remove` 与 `remove-with-output`）**：

- 必须 `!isSelf`；
- 目标处于终态（`finished` / `interrupted` /
  `crashed`）且无存活进程（`processAlive !== true`）；
- 若关联 `historyRun` 存在 `retention.owned === true` 且其 `hold.pid`
  仍存活（通过 `ports.hasActiveRetentionHold?.(runId)`
  检测），则**禁止移除**（防止破坏正在进行的 retention 提交）；
- 满足以上条件时：
  - 始终开放 `remove`（「仅移除记录」）；
  - 若 `outputPath` 非空且 `outputCid` 非空（即存在已挂载到 `local`
    Swarm 的有效输出），同时开放
    `remove-with-output`（「移除记录并删除输出」）。

### 2. `remove`（仅移除记录）的清理范围

- 若存在已终态 `SessionRegistry` 条目：调用
  `sessionRegistry.removeSession(sessionId)` 移除会话条目及关联 `pendingDraft`；
- 若存在本机 `RunRecord`：调用 `removeHistory(state, [runId], storeFactory)`
  释放独占 retention hold、删除日志文件并移除历史记录；
- **严格保留 `local` Swarm 上的 `outputPath` 及其内容**，返回
  `recordRemoved: true`,
  `outputCleanup: { requested: false, status: "not-requested", path: outputPath, reason: null }`。

### 3. `remove-with-output` 防误删守卫（Preview 预检 + Commit 复核）

`SystemConsolePorts` 新增两个纯内聚端口（在 `daemon-api.ts` 注入实现）：

```ts
readonly inspectLocalOutputPath?: (
  outputPath: string,
  signal?: AbortSignal,
) => Promise<{ readonly exists: boolean; readonly cid: string | null }>;

readonly removeSessionAndHistory?: (params: {
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly deleteOutput: boolean;
  readonly expectedOutputPath: string | null;
  readonly expectedOutputCid: string | null;
  readonly assertGuards: () => Promise<OutputGuardAssessment>;
}) => Promise<{
  readonly recordRemoved: boolean;
  readonly outputCleanup: OutputCleanupResult;
  readonly error: string | null;
}>;
```

**两道强制守卫（Preview 与 Commit 两阶段均执行）**：

1. **守卫 1 — 路径存在与 CID 一致性校验**：
   - 将 `outputPath` 经 `normalizeSwarmFsPath` 规范化，解析 `LOCAL_SWARM_URL`
     当前树中该路径对应的 CID：
     - 路径不存在 →
       `status: "missing"`，`reason: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。"`；
     - `CID.parse(actualCid).toV1().toString() !== CID.parse(expectedCid).toV1().toString()`
       →
       `status: "modified"`，`reason: "该输出路径当前内容 CID 与历史记录不一致，可能已被后续编辑或覆盖。"`。
2. **守卫 2 — 跨会话引用守卫**：
   - 收集目标之外的全部引用方，将规范化后的 `normalizedPath` 与
     `normalizedExpectedCid` 逐一比对：
     - **其他活跃 Session**（`s.sessionId !== target.sessionId && s.runId !== target.runId`，且
       `!isSessionTerminal(s.status) || s.processAlive === true`）：检查其
       `inputCid`（`activeRun.inputCid ?? sdkMetadata.inputCid ?? bundleCid`）、`outputCid`、`confirmedCid`、`candidateOutputCid`，以及
       `openTarget`（当 `openTarget.swarmUrl === LOCAL_SWARM_URL` 时检查
       `normalizeSwarmFsPath(openTarget.path) === normalizedPath` 或
       `openTarget.initialCid === normalizedExpectedCid`）；
     - **其他未删除历史 `RunRecord`**（`r.id !== target.runId`）：检查
       `r.outputPath` 规范化后是否等于 `normalizedPath`，或 `r.outputCid`
       规范化后是否等于 `normalizedExpectedCid`。
   - 若命中任意引用 → `status: "protected"`，写入脱敏引用清单
     `blockingRefs`（格式如
     `active-session:<id> (inputCid)`、`history-run:<id> (outputPath)`，最多返回 10 条并标注总数），`reason: "该输出路径或内容仍被其他活跃会话或未删除历史记录引用，已拒绝静默删除。建议改用「仅移除记录」。"`。

**Commit 阶段原子顺序与防破坏保证**：

- 在 `this.mutex.run(LOCAL_SWARM_URL, ...)` 互斥锁内重新执行守卫 1 与守卫 2；
- **任一守卫未通过**：立即中止，**绝不移除历史记录、绝不删除 `local`
  Swarm 路径**，返回 `status: "failed"`, `recordRemoved: false`,
  `outputCleanup: { requested: true, status: "missing" | "modified" | "protected", path, reason, blockingRefs }`；
- **全部守卫通过**：
  1. 先在 `local` Swarm 锁内通过 `commitSwarmPaths` 卸载 `outputPath`（在 `plan`
     回调中再次断言 `bound.toV1() === expectedCid`）；若卸载失败，直接返回
     `status: "failed"`, `recordRemoved: false`,
     `outputCleanup.status: "failed"`，保持历史记录完整；
  2. 卸载成功后，依次执行 `removeSession` 与
     `removeHistory`；若记录移除成功，返回 `status: "completed"`,
     `recordRemoved: true`,
     `outputCleanup.status: "deleted"`；若卸载已成功但记录移除失败，诚实返回
     `status: "failed"`, `recordRemoved: false`,
     `outputCleanup.status: "deleted"` 及精确 `error`。

---

## RQ-04：统一两阶段确认、`controlVersion` 并发漂移防护、防自关与最小权限边界

### 1. 统一两阶段确认流程

全部 7 个写操作（`save` / `discard` / `close` / `cleanup` / `kill` / `remove` /
`remove-with-output`）均强制经过：

1. **阶段 1（`closePreview`）**：校验授权、防自关、动作合法性、执行
   `outputGuard` 预检（如适用）、计算最新 `controlVersion`、签发 60 秒单次有效
   `ticket` 并返回完整后果与警告；
2. **阶段 2（`closeCommit`）**：要求显式 `confirmed: true`、校验调用方与 Daemon
   `generation`、原子消费 `ticket`、再次复核防自关与
   `latestControlVersion === expectedControlVersion === ticket.controlVersion`，全部通过才执行实际写操作。

### 2. 双层防自关硬拦截

- **精准识别自身**：宿主通过 `caller.runId` 精确匹配
  `target.runId === caller.runId`，并同步查找
  `selfSessionId = ports.listSessions().find((s) => s.runId === caller.runId)?.sessionId ?? null`，同时按
  `selfRunId` 与 `selfSessionId` 判定 `isSelf`。
- **彻底移除旧自关后门**：删除 `apps/cli/src/system-console.ts:3007-3011` 与
  `3169-3180` 的异步自关分支。
- **双层拦截**：
  - **宿主层**：`session` 查询对自身返回 `isSelf: true`,
    `allowedCloseActions: []`；`closePreview` 与 `closeCommit` 若命中 `isSelf`
    直接抛出 `CONSOLE_FORBIDDEN`；
  - **前端层**：`SessionInspector` 对 `isSelf === true`
    隐藏全部关闭/终止/清理按钮并显示明确防自关说明。

### 3. 全维度 `controlVersion` 并发漂移防护

`computeControlVersion` 统一扩展为覆盖活跃 Session 与纯历史 Run（详见
[Supplemental.md](./Supplemental.md#rq-07纯历史-run-记录的稳定-controlversion-计算与防重放-ticket-机制)），纳入：

- 身份与运行态：`targetKind`、`sessionId`、`runId`、`origin`、`mode`、`status`、`readOnly`；
- 进程与编辑态：`pid`、`processAlive`、`revision`、`dirty`、`hasPendingDraft`、`pendingDraftCid`、`outcomeStatus`；
- 成果与输出绑定：`confirmedCid`、`outputCid`、`outputPath`、`localOutputActualCid`（`local`
  Swarm 当前解析到的实际 CID）、`retentionState`。

当预览与提交之间会话状态改变、新增未保存修改、进程意外退出、或外部操作覆写了
`local` Swarm 的 `outputPath` 时，`latestControlVersion` 必然变化，提交被
`CONSOLE_STALE_TARGET` 拒绝并提示用户重新预览。

### 4. 精确内置 App CID 授权与最小权限

- 沿用 `ConsoleGrant` 的 `close-session` 权限与 `assertAuthorized` 对
  `currentBuiltinConsoleCid()` 的精确 CIDv1 比对，不放宽授权范围；
- 前端与 MCP 视图绝不接触 Daemon token 或原始 `mcpUrl`；
- 任何关闭、强杀或清理操作绝不触发自动发布至其他共享 Swarm。

---

## RQ-05：诚实结果反馈与 `uncertain` 状态的事实归类与展示口径

### 1. 三类结果事实结构化采集与展示

`SessionInspector.tsx` 在操作完成后渲染独立的「最近操作结果」结构化面板（绑定
`lastCloseOp` 与 `recentOperations[0]`），将结果拆分为三条互不混淆的事实行：

| 事实维度              | 数据来源                                                | 展示口径                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 保存确认**       | `saveRequested`、`savedConfirmed`、`outputCid`、`error` | `saveRequested === false` →「未执行保存」；`savedConfirmed === true` →「已确认保存（`shortCid(outputCid)`）」；`saveRequested && !savedConfirmed` →「保存未确认 / 失败（展示具体 `error`）」                                                                                                          |
| **2. 进程退出**       | `action`、`processExited`、`status`                     | 终态清理动作（`remove` / `remove-with-output`）→「目标已是终态（无存活进程）」；`kill` 且 `processExited` →「进程已强制终止」；其余动作按 `processExited` 分别展示「已确认进程退出」或「进程仍存活 / 尚未确认退出」                                                                                   |
| **3. 记录与输出清理** | `recordRemoved`、`outputCleanup`                        | 展示本机历史与内部 retention 是否已移除；对 `outputCleanup.status` 逐项映射：`not-requested`（`local` Swarm 输出已保留）、`deleted`（`local` Swarm 输出已删除）、`missing` / `modified` / `protected`（守卫已拦截，列出 `reason`、`blockingRefs` 与「改用仅移除记录」建议）、`failed`（删除失败原因） |

### 2. `uncertain` 状态的判定与后续建议

- **判定场景**：
  1. `save` / `close` 等待下游或进程退出超时；
  2. CLI 源会话未在等待窗口内注销；
  3. `kill` 后复核仍观测到 PID 存活；
  4. Daemon 重启导致跨 `generation` 的 `closing` 操作在
     `CloseOperationStore.initDb` 中自动转为 `uncertain`；
  5. 前端调用 `closeCommit` / `closeStatus`
     发生网络中断或连接断开（前端在 UI 层显式标记本地观测为
     `uncertain`，提示无法确认宿主是否已提交）。
- **展示与防护原则**：
  - 使用独立警告徽章（`badge-warn`：「结果未确认」），逐条列明已观测到的事实与缺失的证据；
  - 提供显式「刷新核验状态」按钮重新拉取列表与详情，**绝不假报成功，绝不自动静默重放未完成写操作**。

---

## RQ-06：Web 与 MCP Apps 双入口一致性及 Finder UI、键盘与窄屏承接

### 1. Finder UI 详情区与两阶段确认弹层承接

延续 US-01 / US-04 的 Finder 分栏布局，在 `SessionInspector.tsx`
的「需要排障时 / 结束与清理」区块内将动作清晰分组：

- **正常收尾组**：
  - 脏态 Open 会话：主按钮「先保存再关闭」（`save`）+ 危险按钮「放弃草稿关闭」（`discard`）；
  - 干净态 / 只读 / Exec 会话：主按钮「正常关闭」（`close`）；
  - 异常无活进程残留：次按钮「归档残留记录」（`cleanup`）。
- **强制与清理组**（视觉分隔线隔开）：
  - 运行中 / 卡在关闭中 / 异常活进程：危险按钮「强制终止（`kill`）」；
  - 终态无活进程：次按钮「仅移除记录（`rm`）」，若存在 `outputPath`
    则并列危险按钮「移除记录并删除输出（`rm --delete-output`）」。
- **确认弹层（`CloseConfirmDialog`）**：
  - 明确展示中文动作标题、目标名称 / Session ID / Run
    ID、当前状态、`controlVersion`、完整后果与警告列表、票据过期时间；
  - 当目标为脏态触发关闭确认时，弹层支持直观呈现三选一语义（当前选中动作确认 / 切换至另一脏态关闭动作 / 取消）；
  - 当 `action === "remove-with-output"` 且 `outputGuard.eligible === false`
    时，弹层以醒目警告框列出阻断原因与
    `blockingRefs`，**禁用「确认删除输出」按钮**，并提供「改用仅移除记录」一键切换按钮；
  - 当提交返回 `CONSOLE_STALE_TARGET` 或 `CONSOLE_CONFIRMATION_EXPIRED`
    时，在弹层内提示状态已漂移或票据过期，并提供「重新预览」按钮。

### 2. Web 与 MCP Apps 双入口一致性

- 浏览器 Web 端（`server/app.ts` HTTP 路由）与 MCP
  Apps 嵌入式视图（`web/mcp-view.tsx` 调用
  `console_session`、`console_close_preview`、`console_close_commit`、`console_close_status`）共享同一
  `ConsoleClient` 契约、`ConsoleApp.tsx` 状态机与 `SessionInspector.tsx` 组件；
- `handleSelectRunEntry` 与 `handleRetrySelectedDetail`
  同步扩展为：无论选中项是否拥有活跃 `sessionId`，只要存在 `sessionId ?? runId`
  即调用 `client.session(entry.sessionId ?? entry.runId)`
  加载控制详情，使纯历史 Run 在 Web 与 MCP Apps 双入口均获得一致的 `remove` /
  `remove-with-output` 能力。

### 3. 键盘无障碍与窄屏单栏边界

- **`Escape` 冲突隔离**：确认弹层打开时，弹层 `Escape` 监听使用
  `event.stopImmediatePropagation()`（或向 `SessionInspector` 传入
  `closeModalOpen` 禁用底层窄屏返回监听），确保按一次 `Escape`
  仅取消确认弹层，不误关窄屏详情抽屉。
- **焦点打开与恢复**：
  - 点击任意动作按钮打开弹层前，记录触发元素引用
    `lastActionTriggerRef.current = document.activeElement`；
  - 弹层挂载后自动将焦点移至「取消」按钮（安全默认焦点，避免误触回车执行破坏性提交）；
  - 取消弹层或提交完成后，若 `lastActionTriggerRef.current`
    仍在文档中则恢复焦点；若目标记录已被移除导致按钮卸载，则将焦点有序回退至列表容器或刷新按钮，不丢失键盘焦点。
- **窄屏零横向溢出**：
  - 确认弹层采用
    `width: min(520px, calc(100vw - 24px))`、`max-height: calc(100vh - 32px)`、`overflow-y: auto`；
  - 长 CID、`outputPath`、`blockingRefs` 与操作按钮组统一应用
    `overflow-wrap: anywhere` 与
    `flex-wrap: wrap`，确保在窄屏 / 单栏模式下全部文案可读、操作可达且无横向滚动溢出。

---

## 需求验收映射总表

| 验收项                                 | 核心设计覆盖章节                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| `AC-1` 脏态三选一与保存失败诚实处理    | RQ-01（脏态动作矩阵、干净态确认输出边界、保存失败 / 超时语义）                      |
| `AC-2` 四种收尾与清理动作清晰区分      | 统一类型契约 + RQ-01 / RQ-02 / RQ-03 / RQ-06（状态开放矩阵与预览文案）              |
| `AC-3` 强制终止（`kill`）语义准确      | RQ-02（适用状态、`killSession` 链路、`interrupted` 迁移与不破坏已保存 Target）      |
| `AC-4` 移除记录与删输出防误删守卫有效  | RQ-03（纯历史解析、`remove` 保留输出、`remove-with-output` 两阶段双守卫与原子顺序） |
| `AC-5` 统一安全边界与并发防护          | RQ-04（两阶段确认、双层防自关、全维度 `controlVersion`、精确 CID 授权、不自动发布） |
| `AC-6` 诚实结果反馈与 `uncertain` 处理 | RQ-05（三类结果事实结构化展示、`uncertain` 判定与禁止静默重放）                     |
| `AC-7` 视觉、双入口与无障碍一致        | RQ-06（Finder 分组、Web/MCP 双入口、`Escape` 隔离、焦点恢复、窄屏无溢出）           |
