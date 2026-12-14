# 补充设计：US-07 安全结束工作（RQ-07 ~ RQ-09）

> **Idea ID**：`202612140815732f`（`console-us07-safe-close-and-cleanup`）
>
> **状态**：`technical-spec` 补充设计（回应 `research-scope` 中的工程补充问题
> `RQ-07` 至 `RQ-09`），配套核心设计见 [Spec.md](./Spec.md)。

---

## RQ-07：纯历史 Run 记录的稳定 `controlVersion` 计算与防重放 Ticket 机制

### 1. 统一 `controlVersion` 确定性哈希设计

当前 `apps/cli/src/system-console.ts:884-903` 的 `computeControlVersion` 仅接受
`SessionReadOnlySnapshot`，未覆盖纯历史 `RunRecord`、未覆盖
`pendingDraft`，也未覆盖 `local` Swarm 输出路径的实时绑定状态。

本设计将其升级为统一的纯函数
`computeControlVersion(input: ControlVersionInput): string`，对**活跃 / 注册表 Session**
与**纯历史 Run** 均生成 16 位 SHA-256 十六进制摘要：

```ts
export interface ControlVersionInput {
  readonly targetKind: "session" | "history";
  readonly sessionId: string;
  readonly runId: string | null;
  readonly origin: string;
  readonly mode: string;
  readonly status: string;
  readonly readOnly: boolean;
  readonly pid: number | null;
  readonly processAlive: boolean | null;
  readonly revision: number | null;
  readonly dirty: boolean | null;
  readonly hasPendingDraft: boolean;
  readonly pendingDraftCid: string | null;
  readonly outcomeStatus: string | null;
  readonly confirmedCid: string | null;
  readonly outputCid: string | null;
  readonly outputPath: string | null;
  readonly localOutputActualCid: string | null;
  readonly retentionState: string | null;
}
```

**字段选取与稳定性原则**：

1. **严格纳入漂移敏感维度**：
   - 运行态 / 终态、PID 与存活状态（`status`、`pid`、`processAlive`）；
   - 编辑与草稿态（`revision`、`dirty`、`hasPendingDraft`、`pendingDraftCid`、`outcomeStatus`）；
   - 输出与清理态（`confirmedCid`、`outputCid`、`outputPath`、`localOutputActualCid`、`retentionState`）。
   - 当目标存在 `outputPath` 时，宿主在 `session`、`closePreview` 与
     `closeCommit` 均通过 `inspectLocalOutputPath(outputPath)` 解析当前 `local`
     Swarm 该路径指向的规范化 CIDv1 作为 `localOutputActualCid`（路径不存在时为
     `null`）。因此，若预览之后有外部命令覆盖、删除或重新挂载该路径，`localOutputActualCid`
     立即变化并在 `closeCommit` 触发 `CONSOLE_STALE_TARGET`。
2. **刻意排除高频观测噪声**：
   - 不纳入 `updatedAt`、`sampledAt`、`attachedViewports`、`metadataObservedAt`
     与轮询序号，保证目标真实状态未变化时 `controlVersion`
     跨轮询 100% 稳定，避免无意义误报冲突。
3. **纯历史 Run 确定性映射**：
   - 对于仅存于 `State` 的历史 `RunRecord`，固定
     `targetKind: "history"`、`sessionId: run.id`、`runId: run.id`、`pid: null`、`processAlive: false`、`revision: null`、`dirty: false`、`hasPendingDraft: false`、`pendingDraftCid: null`，结合
     `run.status`、`run.outputCid`、`run.outputPath`、`localOutputActualCid` 与
     `run.retention.state` 计算稳定哈希。

### 2. 两阶段确认 Ticket 生命周期、单次消费与防重放

延续并加固 `apps/cli/src/system-console.ts:450-460, 2970-3100` 的 `CloseTicket`
机制：

```ts
interface CloseTicket {
  readonly ticket: string;
  readonly callerRunId: string;
  readonly callerAppCid: string;
  readonly generation: string;
  readonly targetId: string;
  readonly targetKind: "session" | "history";
  readonly action: ConsoleCloseAction;
  readonly controlVersion: string;
  readonly expiresAtMs: number;
}
```

| 防护机制               | 具体规则与边界                                                                                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **随机熵与绑定**       | `randomBytes(18).toString("base64url")`（144 bit 熵），严格绑定 `callerRunId`、`callerAppCid`、`generation`、`targetId`、`targetKind`、`action` 与 `controlVersion`                                                                                                             |
| **有效期与边界**       | `CONSOLE_TICKET_TTL_MS = 60_000`；校验采用严格不等式 `now >= ticket.expiresAtMs` 即判定过期，删除票据并抛出 `CONSOLE_CONFIRMATION_EXPIRED`                                                                                                                                      |
| **单调用方限额**       | 每次 `closePreview` 前执行 `pruneExpiredTickets()`；单 `callerRunId` 最多持有 `CONSOLE_MAX_TICKETS_PER_CALLER = 16` 张未消费票据，超出返回 `CONSOLE_LIMIT_EXCEEDED`                                                                                                             |
| **单次原子消费防重放** | `closeCommit` 在完成授权、过期与调用方/代际校验后、**执行任何副作用之前**立即 `this.tickets.delete(req.ticket)`。无论后续是否命中 `CONSOLE_STALE_TARGET`、守卫拒绝或执行失败，该票据均不可二次提交，必须重新预览                                                                |
| **跨 Daemon 重启失效** | 票据仅驻留于宿主内存 `Map`，且绑定 `this.ports.generation`（Daemon 每次启动生成新 UUID），重启后旧票据 100% 失效。已持久化的 `console-operations.sqlite` 中旧代际 `status === "closing"` 记录在 `CloseOperationStore.initDb` 加载时自动转为 `status: "uncertain"`，绝不自动重放 |

---

## RQ-08：既有 16 个内置 MCP 工具与控制面契约的向后兼容扩展方式

### 1. 既有 16 个内置 MCP 工具清单（零增删、零改名）

`bundles/system-console/src/server/app.ts`
当前注册的全部 16 个内置 MCP 工具保持**名称与数量完全不变**：

1. `console_overview`
2. `console_swarms`
3. `console_profile`
4. `console_fs_ls`
5. `console_fs_stat`
6. `console_fs_search`
7. `console_runs`
8. `console_session`
9. `console_connections`
10. `console_storage`
11. `console_diagnostics`
12. `console_log`
13. `console_refresh`
14. `console_close_preview`
15. `console_close_commit`
16. `console_close_status`

### 2. 逐工具向后兼容扩展策略

| 工具 / 端点                                                   | 入参兼容性                                                                           | 出参兼容性                                                                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `console_runs` (`GET /api/runs`)                              | **无变更**                                                                           | `ConsoleRunEntry` 仅追加可选字段 `outputPath?: string                                                                                              | null`，既有字段类型与语义 100% 保留 |
| `console_session` (`GET /api/session/:id`)                    | 字段名保持 `sessionId` 不变；语义兼容扩展为可传入注册表 `sessionId` 或纯历史 `runId` | 既有字段全部保留；追加可选字段 `targetKind`、`outputPath`、`outputGuard`，纯历史 Run 的 `allowedCloseActions` 返回 `remove` / `remove-with-output` |
| `console_close_preview` (`POST /api/close/preview`)           | `sessionId` 语义同上；`action` 枚举由 4 项超集扩展为 7 项（新增 `"kill"              | "remove"                                                                                                                                           | "remove-with-output"`）             | 保留全部既有字段（`ticket`、`expiresAt`、`controlVersion`、`target`、`allowedActions`、`warnings`）；追加可选 `outputGuard?: OutputGuardAssessment | null` |
| `console_close_commit` (`POST /api/close/commit`)             | **完全无变更**（仍为 `ticket`、`expectedControlVersion`、`confirmed: true`）         | 保留全部既有字段；`action` 扩展为 7 项，追加可选 `recordRemoved?: boolean` 与 `outputCleanup?: OutputCleanupResult`                                |
| `console_close_status` (`GET /api/close/status/:operationId`) | **完全无变更**                                                                       | 自动返回扩展后的 `CloseOperationRecord`，老调用方可安全忽略新增可选字段                                                                            |

### 3. 安全收紧说明（非破坏性契约变更）

- 唯一有意收紧的行为是对 System
  Console 自身会话的控制：旧代码允许异步自关，US-07 依据安全规范统一收紧为宿主与 UI 双层
  `CONSOLE_FORBIDDEN`
  硬拦截；对所有非自身会话的既有 4 个动作调用保持 100% 兼容。
- `bundles/system-console/src/server/app.ts`
  的文本摘要（`content[0].text`）同步补充 `recordRemoved` 与
  `outputCleanup.status` 的简明描述，便于 MCP 模型直接消费诚实结果。

---

## RQ-09：覆盖率 >= 90% 约束下的测试分层、故障注入与双适配器模拟策略

遵循仓库维护约定（`apps/cli` 与 `bundles/system-console`
四项覆盖率门禁 statements / branches / functions / lines 均 >=
90%，单次运行、无跳过、不排除业务源码），按四层组织测试与故障注入：

### 1. 宿主控制面单测（`apps/cli/test/system-console.test.ts`）

通过可注入的 fake `SystemConsolePorts` 精确覆盖全部正常与异常分支：

- **RQ-01 脏态矩阵与保存失败**：
  - Open 可写脏态（`dirty: true` 与 `hasPendingDraft: true` 分别覆盖）开放
    `save` / `discard` + `kill`；
  - Open 可写干净态与只读 / `exec` 会话仅开放 `close` + `kill`；
  - 模拟 `closeSessionVerified` 返回通道失败 / CAS 写回冲突（`status: "failed"`,
    `savedConfirmed: false`,
    `processExited: false`）与超时（`status: "uncertain"`），断言操作记录诚实落盘且不伪造成功。
- **RQ-02 强制终止（`kill`）**：
  - 覆盖运行中、`closing`、异常活进程三种允许状态，以及异常死进程拒绝 `kill`；
  - 覆盖 `killSession`
    成功退出（`completed`）、调用抛错（`failed`）、发送信号后 PID 仍存活（`uncertain`）三条分支。
- **RQ-03 移除记录与删输出双守卫**：
  - 覆盖注册表终态会话与纯历史 `runId` 两种目标；覆盖活跃 retention
    hold 阻断移除；
  - 覆盖 `remove` 保留 `local`
    Swarm 输出（`outputCleanup.status === "not-requested"`）；
  - 覆盖 `remove-with-output` 全部守卫分支：
    1. `safe`：先卸载输出再移除记录，返回 `recordRemoved: true`,
       `outputCleanup.status: "deleted"`；
    2. `missing` / `modified`：拒绝删除且 `recordRemoved: false`；
    3. `protected`：分别构造**活跃会话引用**（`inputCid`、`confirmedCid`、`openTarget.path`）与**其他历史记录引用**（同
       `outputPath`、同 `outputCid`），验证 `blockingRefs`
       非空且记录与输出均不被破坏；
    4. 卸载失败与“卸载成功但历史移除异常”部分失败分支。
- **RQ-04 / RQ-07 安全边界与票据状态机**：
  - 按 `selfRunId` 与 `selfSessionId` 双向验证
    `session`、`closePreview`、`closeCommit`
    防自关硬拦截（`CONSOLE_FORBIDDEN`）；
  - 验证 `controlVersion` 在状态变化、脏态变化、以及 `localOutputActualCid`
    外部变更时均触发 `CONSOLE_STALE_TARGET`；
  - 验证票据严格 60s 过期边界（`now === expiresAtMs`）、单次消费防重放、超限
    `CONSOLE_LIMIT_EXCEEDED`、跨 `generation` 失效与 `CloseOperationStore`
    重启后 `closing -> uncertain` 收敛。

### 2. Daemon 会话注册表与集成测试（`apps/cli/test/daemon-session-registry.test.ts` 等）

- 验证 `DaemonSessionRegistry.closeSessionVerified` 在干净态 Open 会话执行
  `close` 时不调用 `finish`，并准确提交 `confirmedCid ?? inputCid`；
- 验证 `save` 时下游返回 `isError` 或抛错后恢复原状态并保留 `pendingDraft`；
- 验证 `killSession` 终止进程树、迁移至 `interrupted` 且不影响此前已写回 Swarm
  Target 的内容；
- 验证真实 `local` Swarm 环境下 `commitSwarmPaths` 卸载输出与 `removeHistory`
  协同清理。

### 3. Console Server 与双适配器测试（`bundles/system-console/test/server.test.ts`、`test/mcp-view.test.tsx`）

- 断言 MCP 工具列表仍严格为 16 个且名称不变；
- 验证 `closePreviewInput` 接受全部 7 个 `action` 并拒绝非法值；
- 验证 `console_session` 传入纯历史 `runId` 时 Web HTTP 与 MCP `callServerTool`
  返回一致的 `SessionDetailResponse`；
- 验证 `console_close_preview` / `console_close_commit` / `console_close_status`
  在双适配器间完整透传 `outputGuard`、`recordRemoved`、`outputCleanup`
  与错误码。

### 4. 前端 UI 与无障碍交互测试（`bundles/system-console/test/console.test.tsx`）

使用 Vitest + Testing Library + fake `ConsoleClient` 覆盖：

- 脏态会话展示「先保存再关闭 / 放弃草稿关闭」与弹层三选一；干净态展示「正常关闭」；终态历史记录加载详情并展示「仅移除记录」与「移除记录并删除输出」；
- 自身会话禁用全部破坏性操作并显示防自关说明；
- `remove-with-output` 命中 `protected` / `modified` / `missing`
  时禁用确认删除按钮、展示 `blockingRefs`，点击「改用仅移除记录」可无缝重新预览
  `remove`；
- 操作结果面板分别断言 `completed`、`failed` 与 `uncertain`
  三种状态下的三维度事实行（保存确认 / 进程退出 / 记录与输出清理）及「刷新核验状态」动作；
- 键盘与窄屏验证：打开弹层默认聚焦「取消」、按 `Escape`
  仅关闭弹层不关闭窄屏详情页、关闭后焦点恢复、窄屏（`isNarrow: true`）渲染无异常。

### 5. 验证门禁命令

实现阶段按仓库规范依次执行定向测试与根级门禁：

- `pnpm --filter @ipab/cli test-coverage`
- `pnpm --filter @ipab/system-console test-coverage`
- `pnpm check`（完整 typecheck / lint / format-check / test-coverage / build）
