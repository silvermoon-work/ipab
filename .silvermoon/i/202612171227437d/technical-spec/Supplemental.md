# 补充技术规格：并发边界、可观测管理面与验证方案

> Idea：`202612171227437d`；别名：`session-resource-pressure-management`。
> 本文档回答 [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[ ]`
> 的 3 个补充工程问题（Q6–Q8），与核心设计
> [Spec.md](./Spec.md)（Q1–Q5）配套使用。

---

## Q6：并发竞态防护、二次复核与父子嵌入／CLI 来源边界

### 6.1 无死锁两阶段容量协调、全部 5 个占槽入口与原子去重

当前 `SessionRegistry` 中存在 **5 个实际消耗槽位的入口**：

1. `openSession`
2. `execSession`
3. `spawnOpenTargetForEmbed`（`openTargetForEmbed` 路径）
4. `registerCliSession`
5. `registerCliChannelSession`（包含**新注册**与**无主重连 / unowned
   reconnect**——即将此前非占槽或失联记录重新接入活跃 CLI 通道会话的分支）

以上 5 个入口全部接入异步
`acquireCapacitySlot(options)`。引入异步回收后，若持锁跨越异步协商、进程终止或 embed 卸载回调，并发的
`user_close`、`attach`、保留租约设置或父子 embed 级联回调极易产生**重入死锁**；若在
`acquireCapacitySlot`
之后才注册去重表，并发对同一目标／单例的请求又会触发冗余淘汰。

**无死锁两阶段协调与原子合并设计**：

1. **原子 in-flight 去重合并（安装于异步回收之前）**：
   - `openSession` / `spawnOpenTargetForEmbed` 必须在
     `await acquireCapacitySlot(...)` **之前同步写入** `inFlightOpenByKey`；单例
     `execSession` 必须在 `await acquireCapacitySlot(...)` **之前同步写入**
     `inFlightSingletonByCid`（`inFlightSingletonExecByAppCid`）。
   - 并发请求命中同一 `reuseKey` 或同一单例 `appCid`
     时直接合并等待该 Promise，不重复触发容量回收。
   - 在 `try / finally` 中严格保证：无论是异常抛错还是 `AbortSignal`
     取消，都会无条件调用 `releaseSlot()`（若已占位）并清理 `inFlightOpenByKey`
     / `inFlightSingletonByCid`。
2. **两阶段无死锁容量协调（绝不跨异步 I/O 持锁）**：
   - **阶段 1（短同步／微临界区锁）**：仅在无 `await` 的同步临界区内完成：执行
     `pruneStaleViewportAttachments` 与过期租约清理 → 校验 Canonical
     Console 专用管理槽位（通过宿主内部 `isConfiguredConsoleApp(resolvedAppCid)`
     判定，绝不信任调用方传参，最多允许 1 个已配置 Console 独立于普通
     `maxSessions` 之外运行）→ 检查普通占槽
     `normalActiveSlotCount() < maxSessions`；若足够则原子递增
     `pendingSessionStarts++` 并立即退出临界区。若已满，从
     `reclaimInProgress === false` 的候选池选出受害者，**原子标记
     `victim.reclaimInProgress = true` 并捕获
     `claimedEpoch = victim.lifecycleEpoch`**，**立即释放锁**。
   - **阶段 2（锁外执行全部异步操作）**：在**不持有容量锁**的前提下执行内存快照刷新（如需）、`reclaimSession`
     协商退出、`killProcessTreeAsync` 以及 `embedManager.detachAllForParent`
     级联回调，彻底消除与并发
     `user_close`、前台附着、保留租约或 embed 卸载反调之间的死锁风险。
   - **阶段 3（重新进入短同步临界区提交与有界重试）**：在 `finally`
     中重新进入短同步临界区，清除
     `victim.reclaimInProgress = false`，根据最新占槽状态决定占位成功或发起下一轮认领。单次
     `acquireCapacitySlot`
     的总认领重试次数严格封顶（`maxAttempts = Math.max(1, maxSessions)`），防止高并发争抢下无限循环。
3. **内存压力监控轮次（`runMemoryPressureCycle`）**：
   - 仅用轻量布尔单飞守卫 `memoryPressureCycleRunning`
     防重入（当前有轮次在跑时新 tick 直接跳过）；内部同样遵循“短同步临界区认领
     `reclaimInProgress = true` + 捕获 `lifecycleEpoch` → 释放锁执行异步
     `reclaimSession` → 短同步临界区清除标记”的两阶段模式。
4. **单会话原子仲裁（`lifecycleEpoch` + `user_close` 抢占 +
   `pendingKillReasonCode`）**：
   - 在 `InternalSession` 新增单调递增
     `lifecycleEpoch: number`（添加／主动刷新前台附着、设置／续期有效
     `backgroundRetention`、或发起显式 `user_close`
     时递增）、`userCloseRequested: boolean` 与 `reclaimInProgress: boolean`。
   - **并发 `user_close` 抢占**：若用户在 `resource_pressure`
     协商期间对该会话发起 `closeSession` / `closeSessionVerified` /
     `session_close`，立即置 `session.userCloseRequested = true` 并递增
     `session.lifecycleEpoch`；压力回收在 Step 4 强杀前复核检测到
     `userCloseRequested === true` 时**立即中止强杀升级**（记
     `outcome: "aborted_user_close"`），把控制权完整交还 `user_close`
     的非强杀契约。
   - **泛化强杀归因**：以
     `pendingKillReasonCode: "user_cancelled" | "resource_pressure_killed" | null`（配
     `pendingKillError: string | null`）替代原有布尔 `killedByUser`，在调用
     `killProcessTreeAsync` 前原子写入，确保 `managedApp.exited` 终态精确记录
     `"interrupted"` + `"resource_pressure_killed"` 而永不误归因。

### 6.2 原子二次复核状态不变量表

在 `reclaimSession` 的两个关键检查点统一使用规范 helper
`isSessionEffectivelyForeground(session, now)`（取代原始
`hasAttachedClients`）与 `lifecycleEpoch` 强制验证全部不变量：

| 检查点                            | 复核条件                                                                                                                                                                                                                                                                                    | 不满足时的行为                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **协商前（Pre-negotiation）**     | 会话仍在 `sessions` 表、`origin === "daemon"`、非终态、非 `starting`/`closing`、`!closingPromise`、`session.lifecycleEpoch === claimedEpoch`、`!session.userCloseRequested`、`!isSessionEffectivelyForeground(session, now)`、刷新过期附着／租约后仍属当前 `trigger` 允许的 `lifecycleTier` | 跳过该候选（`skipped_ineligible`），释放 `reclaimInProgress` 后进入下一轮有界尝试                                                                                                                                                                                                                                                                                                                  |
| **强杀前（Pre-kill 原子提交前）** | 协商未正常退出后，在提交不可逆强杀前原子复核：`!isSessionTerminal(status)`、PID 仍存活、`!session.userCloseRequested`、`!isSessionEffectivelyForeground(session, now)`、`session.lifecycleEpoch === claimedEpoch`（且未新授予受保护的有效 `backgroundRetention`）                           | `userCloseRequested` → `aborted_user_close`（交还 `user_close` 非强杀）；前台重连 → `aborted_reattached`；新获保留租约 → `aborted_retained`。全部通过后原子写入 `pendingKillReasonCode = "resource_pressure_killed"` 再执行强杀；若强杀后 `waitForProcessExit` 超时仍未验证进程退出，保持占槽非终态（`"disconnected"` + `processAlive: true` 或 `"closing"`）并返回 `ReclaimOutcome = "uncertain"` |

### 6.3 父子嵌入关系（含外部嵌入引用）、进程树边界与凭据隔离

基于 `apps/cli/src/daemon-embed-session.ts` 与 `SessionRegistry` 现有
`embeddedViewports` / `childEmbedIds` / `ephemeralLifecycle`
机制，明确以下边界：

1. **统一规范前台判定（`isSessionEffectivelyForeground`）**：
   - 分级判定与预协商／预强杀守卫全部共用环路安全 DFS 函数
     `isSessionEffectivelyForeground(session, now, visited)`：
     - `attachedBrowserClients.size > 0` → `true`；
     - 存在未过期 `attachedViewports` 条目 → `true`；
     - 存在至少一个存活父会话本身
       `isSessionEffectivelyForeground(parent, now, visited) === true` →
       `true`；
     - 其余（包含**仅被后台父会话嵌入的子会话**）→ 严格返回
       `false`，消除分类为可回收但守卫误判前台的矛盾。
2. **保留父会话传递保护**：若子会话所有存活父会话均非前台，但至少一个处于
   `"background_retained"`，子会话继承
   `"background_retained"`，防止在保留父会话工作期间撕裂其嵌入面板。
3. **父会话回收时的级联语义**：
   - 无论父会话经协商退出（`teardownEmbedsAndDownstream`）还是升级强杀（`killSessionInternal`），均在**容量锁外**复用既有
     `embedManager.detachAllForParent(parentId, { graceMs: 0, dirtyPolicy: "negotiate-close" })`：
     - **临时派生子会话（`ephemeral_spawn`）**：归属父会话独占，随父会话脱离触发
       `embed_parent_cleanup`
       关闭；若因父会话强杀后仍拒绝退出，则立即转为无附着的
       `"background_reclaimable"`，在后续压力轮次可被正常回收，不留孤儿。
     - **外部已存在子会话（`attach` 模式）**：仅解除该父会话的
       `embeddedViewports` 引用并撤销对应
       `embedToken`，**绝不连带杀死外部子会话**；外部子会话回归自身独立的附着／保留分类。
4. **安全、凭据隔离与进程树终止边界诚实声明**：
   - 强杀回收严格调用 `releaseSessionScope(session)`，按 `sessionId` 与 `runId`
     精确撤销 `staticContentRegistry`、`previewThumbnailRegistry`、`viewGrants`
     与 `embedToken`，不跨会话波及或泄漏 `uiToken`。
   - `apps/cli/src/process-kill.ts`
     终止目标会话的 POSIX 进程组（`-pid`）或 Windows 进程树（`taskkill /PID <pid> /T /F`，校验
     `pid !== process.pid`）并验证**根 PID** 退出；在 POSIX 上主动通过
     `setsid`/`setpgid`
     脱离进程组的孙进程可能存活，属诚实声明的操作系统边界（不声称 OS cgroup /
     Windows Job Object 级硬隔离）。

### 6.4 CLI 来源会话（`origin === "cli"`）边界

- `registerCliSession` 与 `registerCliChannelSession` 注册的 `origin === "cli"`
  会话对应用户终端内直接运行的进程，虽然计入普通 `activeSlotCount()`
  以便全局容量可见，但**永久排除**在 Daemon 自动资源回收候选池之外（归类
  `"foreground"`，并在满额报错 `blockedSummary.cliOrigin`
  中单独计数）；同时其 IPC 握手**不**广告 `"background-retention"` 能力（避免旧
  `cli-daemon.ts` 分发器因未知帧报错）。
- 当 `registerCliSession` 或
  `registerCliChannelSession`（含新注册及无主重连）触发满额时，均通过
  `acquireCapacitySlot`
  先尝试回收可回收的 Daemon 托管后台会话以腾出槽位；若仍满则拒绝并提示用户。

---

## Q7：配置、持久化、可观测性与管理面协同

### 7.1 运行期配置（`apps/cli/src/config.ts`，支持实时生效）

延续 `embed.maxPerParent` 与 `console.cid` 的实时读取模式：在 `DaemonService`
中通过 getter（`getSessionPolicyConfig()`）按需读取 `effectiveConfig(...)`，修改
`ipab config set session.*`
后**无需重启 Daemon 立即生效**。所有新增键均保持最小必要集合与清晰边界：

| `ConfigKey`                           | 环境变量覆盖                                   | 默认值                | 合法范围／校验规则                                                                                                                                   |
| ------------------------------------- | ---------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.maxManaged`                  | `IPAB_MAX_MANAGED_SESSIONS`（兼容既有 env）    | `8`                   | 正安全整数 `>= 1`（支持 `"default"`）                                                                                                                |
| `session.idleTimeoutMs`               | `IPAB_SESSION_IDLE_TIMEOUT_MS`（兼容既有 env） | `600000`（10 分钟）   | 非负安全整数 `>= 0`（`0` 关闭空闲计时）                                                                                                              |
| `session.viewportIdleTtlMs`           | `IPAB_SESSION_VIEWPORT_IDLE_TTL_MS`            | `300000`（5 分钟）    | 非负安全整数 `>= 0`（`0` 关闭按会话 viewport 过期）                                                                                                  |
| `session.memoryLimitMb`               | `IPAB_SESSION_MEMORY_LIMIT_MB`                 | `null`（Opt-in 关闭） | 正安全整数（MB）或 `null` / `"default"`（如 `2048`）                                                                                                 |
| `session.memoryPressureHighPercent`   | `IPAB_SESSION_MEMORY_PRESSURE_HIGH_PERCENT`    | `null`（Opt-in 关闭） | `null` / `"default"`（关闭宿主机水位）或整数 `50..99`（如 `90`）                                                                                     |
| `session.memoryPressureLowPercent`    | `IPAB_SESSION_MEMORY_PRESSURE_LOW_PERCENT`     | `80`                  | 整数 `40..98`（当 `memoryPressureHighPercent` 启用时生效；运行期强制 `low < high`，若 `low >= high` 则夹紧为 `Math.max(40, high - 5)` 并写诊断警告） |
| `session.memorySampleIntervalMs`      | `IPAB_SESSION_MEMORY_SAMPLE_INTERVAL_MS`       | `30000`（30 秒）      | `0`（关闭后台轮询）或整数 `5000..300000`                                                                                                             |
| `session.reclaimNegotiationTimeoutMs` | `IPAB_SESSION_RECLAIM_NEGOTIATION_TIMEOUT_MS`  | `3000`（3 秒）        | 整数 `500..30000`（对齐 `IPAB_SHUTDOWN_GRACE_*`）                                                                                                    |
| `session.reclaimExitGraceMs`          | `IPAB_SESSION_RECLAIM_EXIT_GRACE_MS`           | `2000`（2 秒）        | 整数 `500..30000`                                                                                                                                    |
| `session.retentionDefaultTtlSeconds`  | `IPAB_SESSION_RETENTION_DEFAULT_TTL_SECONDS`   | `1800`（30 分钟）     | 整数 `1..86400`                                                                                                                                      |
| `session.retentionMaxTtlSeconds`      | `IPAB_SESSION_RETENTION_MAX_TTL_SECONDS`       | `86400`（24 小时）    | 整数 `60..604800`（运行期保证 `default <= max`）                                                                                                     |
| `session.reclaimRetainedOnCritical`   | `IPAB_SESSION_RECLAIM_RETAINED_ON_CRITICAL`    | `false`               | 布尔 `true \| false`                                                                                                                                 |

- **安全默认行为**：Quota 槽位压力回收与 MCP Per-Session
  Viewport 空闲清扫（`session.viewportIdleTtlMs = 300000`）**默认开启**；宿主机／托管内存压力自动回收默认
  **Opt-in 关闭**（`memoryLimitMb = null` 且
  `memoryPressureHighPercent = null`），消除开发机与子进程测试的意外强杀。
- 向后兼容：`SessionRegistryOptions` 显式传入的 `maxSessions` / `idleTimeoutMs`
  在单测构造时仍优先于默认值；在 `DaemonService` 生产装配时接入实时配置读取器。

### 7.2 持久化（`sessions.json`）与诊断事件日志

- **`sessions.json`（保持 `v: 1` 兼容，无破坏性迁移）**：
  - `backgroundRetention`
    属于运行期进程租约，Daemon 重启后托管进程控制通道本就失效，故**不**将活跃租约持久化为重启后继续生效的状态；
  - 回收后的终态原因码 `"resource_pressure"` 与 `"resource_pressure_killed"`
    加入
    `REASON_CODES`（`apps/cli/src/daemon-session-registry.ts:199`），通过既有
    `PersistedSessionRecord.reason` 与 `error`
    字段自动持久化，重启后仍可完整审计历史回收记录。
- **内存环形缓冲与诊断日志**：
  - `SessionRegistry` 维护最近 `MAX_RECENT_RECLAIM_EVENTS = 50` 条
    `ReclaimEventRecord` 环形缓冲（供 `/v1/sessions/pressure` 与 `daemon_status`
    读取）。
  - 每次回收、租约变更（授予／续期／撤销／到期）与压力状态跃迁（`normal ↔ high ↔ critical`）均通过
    `this.onDiagnostic(...)` 写入 Daemon 诊断日志。

### 7.3 管理面协同扩展（不改动外部 `ipab-apps` / `ipab-sdk` 仓库）

1. **会话视图增补字段（`SessionSummary` / `SessionDetail` /
   `SessionReadOnlySnapshot`）**：
   - 增量附加只读字段：`lifecycleTier: SessionLifecycleTier | null`、`reclaimable: boolean`、`backgroundRetention: SessionBackgroundRetention | null`、`memoryBytes: number | null`、`memorySampledAt: string | null`、`memorySource: ProcessMemorySource`、`lastActivityAt: string`、`detachedAt: string | null`。
   - 对现有消费者保持纯增量向后兼容。
2. **Daemon HTTP API（`apps/cli/src/daemon-api.ts`）**：
   - `GET /v1/daemon/status`：增量返回
     `maxSessions`、`activeSlots`、`tierCounts: { foreground, backgroundRetained, backgroundReclaimable }`、`memoryPressure`
     摘要（`state`、`daemonRssBytes`、`managedSessionsMemoryBytes`、`unknownMemorySessions`、`hostMemoryAvailableBytes`、`hostMemoryTotalBytes`、`hostMemoryUsedPercent`、`memoryLimitMb`）与
     `recentReclaimsCount`。
   - `GET /v1/sessions/pressure`（新增只读诊断端点）：返回完整压力快照、当前按
     `"quota"` 与 `"memory_pressure"` 两种视角的 `ReclaimCandidateEntry[]`
     排序依据（含每条 `reasonSummary`）以及 `recentReclaims`。
   - `PUT /v1/sessions/:id/retention` 与
     `DELETE /v1/sessions/:id/retention`：管理后台保留租约。
3. **CLI（`apps/cli/src/cli.ts` + `daemon-client.ts`）**：
   - 新增 `ipab session retain <SESSION_ID> --reason <TEXT> [--ttl <SECONDS>]`
     与 `ipab session unretain <SESSION_ID>`（支持 `--json`）。
   - 新增 `ipab session pressure`（支持
     `--json`），打印当前槽位占用、宿主机与托管会话内存、Daemon
     RSS、候选回收顺序与最近回收事件。
   - `ipab session list` 与 `ipab daemon status`
     的人类可读表格增量显示分级／保留状态／内存列（未知显示 `unknown`）。
4. **MCP（`apps/cli/src/daemon-mcp.ts`）**：
   - `daemon_status` 返回体增量包含
     `maxSessions`、`activeSlots`、`tierCounts`、`memoryPressure` 与
     `recentReclaims`（摘要）。
   - 新增静态工具 `session_retention_set`（`sessionId`, `reason: string | null`,
     `ttlSeconds?: number`）。
   - `session_list` / `session_inspect` 自动透出新增的
     `lifecycleTier`、`backgroundRetention`、`memoryBytes` 字段。
5. **System Console 宿主端口（`apps/cli/src/system-console.ts`）**：
   - 不要求在本 Idea 修改外部 `silvermoon-work/ipab-apps`
     前端代码；仅在宿主侧做向后兼容的只读能力增强：
     - `SystemConsolePorts` 可选增加
       `observeSessionPressure?: () => SessionPressureOverview`；
     - `ConsoleRunEntry` 增量透出 `SessionReadOnlySnapshot` 的
       `lifecycleTier`、`reclaimable`、`backgroundRetention`、`memoryBytes`、`memorySource`；
     - `overview` 查询结果增量附加 `pressure` 观测对象（遵循既有
       `Observation<T>`
       包裹格式：`value`、`source: "session-registry+process-memory"`、`observedAt`、`sampledAt`、`completeness`、`stale`、`error`）。旧版 Console 前端自动忽略未知字段，新版 Console 可直接消费。

---

## Q8：自动化验证方案

验证体系严格对齐仓库现有
`pnpm run check`（`typecheck`、`lint`、`format-check`、`test-ci`、`test-coverage`
且满足 4 项 90% 全局覆盖率阈值），**绝不**以文档检查或纯模拟替代真实进程与真实资源回收验证。

### 8.1 单元测试矩阵（确定性时钟 + 注入式采样器）

| 测试文件                                        | 覆盖目标与关键用例                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/app-protocol/test/protocol.test.ts`   | `"resource_pressure"` 合法性校验；`lifecycle.retention.set` / `release` / `response` 帧类型守卫、非法 `ttlMs`/`reason` 拒绝、超长边界拦截                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/cli/test/process-memory.test.ts`          | 1) Linux `/proc/<pid>/stat`（含括号与空格进程名）与 `/proc/<pid>/status` + `/proc/meminfo` 解析；<br>2) macOS `ps -axo` + `vm_stat` 解析；<br>3) Windows CIM 文本行解析；<br>4) 多层子进程树求和、PID 环路保护、排除 Daemon 自身 PID；<br>5) 命令超时／失败／根 PID 缺失严格降级为 `memoryBytes: null, source: "unavailable"`（绝不为 `0`）；<br>6) **真实进程测试**：在当前宿主 OS 派生真实 Node 子进程（含孙进程），校验 `memoryBytes > 0`、`processCount >= 2`、`daemonRssBytes > 0`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `apps/cli/test/config.test.ts`                  | 全部新增 `session.*` 配置键默认值（重点验证 `memoryLimitMb: null`、`memoryPressureHighPercent: null`、`memoryPressureLowPercent: 80`、`viewportIdleTtlMs: 300000`）、合法范围、非法输入报错、环境变量覆盖（重点验证既有 `IPAB_MAX_MANAGED_SESSIONS` 与 `IPAB_SESSION_IDLE_TIMEOUT_MS` 向后兼容）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/cli/test/daemon-mcp-tools.test.ts`        | 更新因新增静态工具 `session_retention_set` 引起的精确工具数量断言：可见 MCP 工具总数 **`49 → 50`**、Session 类工具数量 **`10 → 11`**，并验证既有 MCP 工具合约零回归                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/cli/test/daemon-session-pressure.test.ts` | 1) **三态分类、被动轮询与 Viewport 活跃性**：Browser SSE 活跃附着与半开断连清理；仅主动交互（`session_open`/`exec`/`view`/`call`/`ui_call`/`ui_fetch`/`ui_read_resource`、`POST /ui/sessions/:id/rpc`）刷新 `attachedViewports`；被动轮询与只读探测（`session_ui_wait`、`session_inspect`、`session_list`、`GET /v1/sessions/:id`）**绝不**刷新 `attachedViewports` 或 `lastActivityAt`；验证 MCP 长驻 SSE 流在空闲时**不被杀死／过期**，仅单会话 `attachedViewports` 在 `viewportIdleTtlMs` 后过期转 `detached`；`dirty`/`pendingDraft` 不豁免；启动附着宽限期；<br>2) **后台保留租约与条件化能力广告**：App IPC 授予／续期／撤销、跨会话越权拒绝、Operator 覆盖 App 租约、TTL 自动到期自愈、与 `session.singleton` 独立、`idleTimeoutMs` 跳过保留会话并在过期后恢复计时；验证 `"background-retention"` 仅在 Daemon 托管会话广告、在 CLI 来源运行（`cli-daemon.ts`）中**不**广告；<br>3) **候选排序确定性**：保护层级 → slot 释放核查 → 可知内存降序 → LRU 升序 → `sessionId` 决胜；全未知内存平滑退化为 LRU；<br>4) **全部 5 个占槽入口、原子合并与 Canonical Console 预留槽位**：验证 `openSession`、`execSession`、`spawnOpenTargetForEmbed`、`registerCliSession` 与 `registerCliChannelSession`（新注册 + 无主重连）全部走 `acquireCapacitySlot`；验证 `inFlightOpenByKey` / `inFlightSingletonByCid` 在异步回收前同步写入并在错误或 `AbortSignal` 时清理；全部受保护时抛含 `blockedSummary` 的 `MAX_SESSIONS_REACHED`；验证 `isConfiguredConsoleApp(resolvedAppCid)` 规范识别 `builtin://console` 与原始 CID（拒绝伪造标记），仅允许 1 个已配置 Console 在普通满额或 `maxManaged` 低于占槽数时使用专用管理槽位，且非单例旧 Console 已运行时第二次不可再绕过配额；<br>5) **内存压力路径（Opt-in）**：验证默认 `memoryLimitMb: null` & `memoryPressureHighPercent: null` 不触发内存强杀；显式配置后验证预算与宿主机水位滞回状态机（`normal → high → critical → normal`）、冷却期防抖、单轮最多回收 2 个、`reclaimRetainedOnCritical` 默认 `false` 保护与开启后仅在 `critical` 耗尽普通后台时回收；<br>6) **有界协商到强杀、`lifecycleEpoch`、`user_close` 抢占与 `process_exit` 超时**：`rejected` / `timed_out` / 旧 App 抛出或忽略 `"resource_pressure"` 均在原子二次复核后写入 `pendingKillReasonCode = "resource_pressure_killed"` 并升级强杀（`managedApp.exited` 准确归因为 `"interrupted"` + `"resource_pressure_killed"`，永不误归因）；`process_exit` 超时未确认退出时保持占槽非终态（`"disconnected"` + `processAlive: true` 或 `"closing"`）并返回 `ReclaimOutcome = "uncertain"`；协商期间用户重新附着（`aborted_reattached`）、新获租约（`aborted_retained`）或并发 `user_close` 抢占（`aborted_user_close`）均中止强杀；验证既有 `TC-14..TC-22`（尤其 `TC-19` `idle_timeout` 退避与 `user_close` 不强杀）全部绿灯；<br>7) **两阶段无死锁并发与统一前台判定**：并发多路 `openSession` + `runMemoryPressureCycle` + 并发 `user_close`/embed 卸载无死锁、无双重回收、无无限重试；`isSessionEffectivelyForeground` 环路安全且对仅被后台父会话嵌入的子会话分类与强杀守卫完全一致；父回收级联临时子且不杀外部附着子；`origin === "cli"` 不入自动回收池 |

### 8.2 真实进程端到端集成测试（`apps/cli/test/daemon-session-pressure-e2e.test.ts`）

在隔离临时 `stateDir` 启动真实 Daemon HTTP + MCP 服务与真实 Node Child
App 进程（无 mock 进程）：

1. **真实 App IPC 保留声明闭环**：启动真实 App 子进程，通过
   `context.setBackgroundRetention({ reason: "batch job", ttlMs: 30_000 })`
   声明后台保留；在 `session.maxManaged = 2`
   满额下再启动第 3 个会话，验证系统跳过保留会话、精准回收另一未保留的
   `detached` 真实子进程并成功启动第 3 个会话。
2. **真实拒绝协商 → 受控强杀闭环**：启动一个在收到 `resource_pressure`
   时显式返回 `{ accepted: false, reason: "busy" }` 的真实 `detached`
   App 子进程，触发槽位／内存压力回收；验证：
   - 宿主先下发
     `lifecycle.shutdown.request`（`reason: "resource_pressure"`），收到拒绝后升级
     `killProcessTreeAsync`；
   - OS 层真实 PID 确认退出（`isProcessAlive(pid) === false`）；
   - 会话状态诚实落盘为
     `status: "interrupted"`、`reason.code: "resource_pressure_killed"`、`saved: false`、`outputCid: null`，且原会话历史记录、交接便签与既有已确认输出未被删除。
3. **管理面全链路校验**：验证满额状态下
   `GET /v1/daemon/status`、`GET /v1/sessions/pressure`、`PUT/DELETE /v1/sessions/:id/retention`、MCP
   `daemon_status` / `session_retention_set` 与 CLI `ipab session retain` /
   `unretain` / `pressure` 均可正常响应并实时反映配置变更。

### 8.3 仓库门禁与包级覆盖率验证命令

后续实现阶段须逐项通过以下仓库及包级覆盖率门禁命令，确保全部 4 项覆盖率指标（statements、branches、functions、lines）均维持
`>= 90%`：

```bash
pnpm run typecheck
pnpm run lint
pnpm run format-check
pnpm --filter @ipab/app-protocol run test
pnpm --filter @ipab/app-protocol run test-coverage
pnpm --filter @ipab/cli run test-ci
pnpm --filter @ipab/cli run test-coverage
pnpm run test-coverage
pnpm run check
```
