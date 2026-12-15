# 核心设计：统一 Session / Run 身份与可编辑便签

> **Idea ID**：`202612150113ed4c`（`session-run-id-and-notes`）
>
> **状态**：`technical-spec` 核心设计（逐条回应
> [research-scope/Spec.md](../research-scope/Spec.md) 中 4 项用户关注问题
> `Q1`–`Q4`），配套补充设计见
> [Supplemental.md](./Supplemental.md)（`Q5`–`Q8`）。
>
> **基线依据**：[需求规格](../requirements/Spec.md)（已接受版本
> `7d977fa58ad1caefcc565077a4826db10d916622`）、[调研范围](../research-scope/Spec.md)（已接受版本
> `090cba0d720c487f683f6a15c4b5aa2271ed5514`）。

## 设计总览

本设计围绕“**单一规范 UUID 身份 + 全生命周期可编辑便签 +
SQLite 当前值与事件表**”三条主线展开，在不改变既有运行生命周期、复用匹配、关闭协商、脏数据保护与权限边界的前提下，统一所有入口的 Session
/ Run 模型：

1. **身份统一（Q1）**：`DaemonService.handleRunPrepare`（`apps/cli/src/daemon-api.ts`）为
   `open` / `exec` 生成唯一 UUID
   `runId`；`SessionRegistry`（`apps/cli/src/daemon-session-registry.ts`）在创建托管 Session 时直接采用
   `sessionId = prepared.runId`，彻底移除 `nextSessionNumber` 与 `sN`
   二次分配。运行期、历史视图与外部链接全程共享同一 UUID。
2. **全生命周期可编辑与严格解耦（Q2）**：Note 写入仅以“规范记录仍被保留（存在于
   `SessionRegistry`、`activeRuns` 或 `State.runs`
   之一）且调用方有权访问”为前提，覆盖全部 8 种 `SessionStatus`
   与纯历史 Run 记录；已删除或不存在的 ID 必须失败且绝不重建记录。Note 写路径与进程存活、闲置计时器、`detached`
   激活、结束时间、运行状态、产物 CID、关闭协商及脏保护完全解耦。
3. **人工 / Agent 注释与系统事实分层（Q3）**：所有读契约统一暴露三元投影
   `{ note: string | null, noteUpdatedAt: string | null, noteVersion: number }`，在 CLI
   / MCP / Console 中独立展示并标注“便签更新时间”，与
   `status`、`endedAt`、`outputCid`
   及保存观测清晰隔离；无便签时保持既有展示，永不将便签解读为“可安全关闭”或纳入复用键。
4. **SQLite 持久化模型（Q4）**：复用 Daemon 既有
   `state.sqlite`（`apps/cli/src/state.ts`），将 `STATE_SCHEMA_VERSION` 从 `2`
   升级至 `3`，新增当前值表 `session_notes` 与只追加事件表
   `session_note_events`（主键 `(session_id, seq)`），不使用 JSONL，不使用链式
   `prev_event_id`。在单次 `BEGIN IMMEDIATE`
   事务内原子更新当前值并追加事件，支持 O(1) 当前读取与按 `(session_id, seq)`
   直接分页查询。

---

## Q1：如何直接沿用 Run ID，让运行期与历史 Session 使用同一身份，移除重复编号？

### 1. 现状问题核对

当前代码库中存在两次独立 ID 生成：

- `apps/cli/src/daemon-api.ts` 的 `handleRunPrepare()` 在运行准备阶段调用
  `const id = randomUUID()` 生成 `PreparedRun.runId`，并用于日志目录
  `logs/<runId>`、运行时目录 `runtime/<runId>`、Store 持有者
  `ipab:<identity>:run:<runId>`、`activeRuns` 键以及最终写入 `state.sqlite`
  `runs(id, value)` 的主键。
- `apps/cli/src/daemon-session-registry.ts` 的 `launchDaemonSession()`（以及
  `registerCliSession()`、`registerCliChannelSession()`）随后又调用
  `allocateSessionId()` 分配递增的 `s1`、`s2`…（由 `nextSessionNumber`
  维护并持久化在 `sessions.json` v2），导致运行期
  `sessionId = "s1"`、`runId = "<uuid>"`，而运行结束移出 `SessionRegistry`
  后，`mapRunRecordToUnifiedSession()` 又以
  `sessionId: record.id`（UUID）投影，造成同一运行前后身份分裂。

### 2. 新建 `open` / `exec` 的统一身份创建流

新建托管会话全程只生成一次 UUID，不再发生第二次编号分配：

```text
openSession / execSession / spawnEmbedSession
  │
  ├─ 1. SessionRegistry.reserveCapacitySlot()
  ├─ 2. runHost.prepareRun(...)
  │       └─ DaemonService.handleRunPrepare():
  │            id = randomUUID()  ──▶ 唯一规范 UUID
  │            若准备阶段失败（且 history=true 且已解析 appCid）：
  │              cleanupOnFailure() 仅写入 runs(id, status="failed")，直接抛错
  │              ▶ 不调用 launchDaemonSession()，绝不虚构活跃 Session
  ├─ 3. SessionRegistry.launchDaemonSession(mode, prepared, meta)
  │       └─ const sessionId = prepared.runId   // 强制 sessionId === runId
  │       └─ assertCanonicalSessionIdAvailable(sessionId)
  │       └─ 创建 InternalSession（sessionId = prepared.runId, runId = prepared.runId）
  │       └─ startManagedAppFor(prepared, sessionId, ...)
  │       └─ ContextServer / 浏览器宿主路径 /ui/sessions/<uuid> / embed 通道全部使用同一 UUID
  └─ 4. 运行结束：
          handleRunFinish / handleRunCancel 写入 State.runs(id = <uuid>)
          SessionRegistry 更新终态（sessionId = <uuid>, runId = <uuid>）
```

关键实现变更点：

1. **移除 `nextSessionNumber` 与 `allocateSessionId()`**：
   - 从 `SessionRegistry`（`apps/cli/src/daemon-session-registry.ts`）移除
     `nextSessionNumber` 字段及 `allocateSessionId()` 方法。
   - `sessions.json` 升级至 `v: 3`（迁移与旧 `sN` 兼容规则详见
     [Supplemental.md Q5](./Supplemental.md#q5cli-注册独立嵌入和缺少-run-id-的旧记录如何获得一致身份旧编号链接及引用如何兼容迁移)），不再持久化
     `nextSessionNumber`。
2. **`launchDaemonSession()` 强制沿用 `prepared.runId`**：
   - 将 `const sessionId = this.allocateSessionId()` 替换为
     `const sessionId = prepared.runId`。
   - 校验 `prepared.runId`
     非空且不与现存活跃记录冲突（正常情况下 UUIDv4 唯一；若意外碰撞则抛出
     `SessionRegistryError("SESSION_ID_CONFLICT", ...)` 而非悄悄重分配）。
3. **CLI 通道与注册路径同步收敛**：
   - `registerCliChannelSession()`（`daemon-api.ts` 的 `handleRunChannelOpen`
     调用，必传 `runId`）直接使用 `sessionId = params.runId`。
   - `registerCliSession()`（`cli-daemon.ts` 携带 `runId: prepared.runId`
     调用）优先使用 `params.runId` 作为 `sessionId`；无 `runId`
     的独立/旧调用方规则见
     [Supplemental.md Q5](./Supplemental.md#q5cli-注册独立嵌入和缺少-run-id-的旧记录如何获得一致身份旧编号链接及引用如何兼容迁移)。
4. **复用键与嵌入会话**：
   - `openSession()` 的 `reuseKey`
     仅基于目标/应用/Swarm 解析结果（`ResolvedOpenTarget.reuseKey`），返回复用会话时直接返回其规范 UUID
     `sessionId`。
   - `spawnEmbedSession()` 复用 `prepareRun` →
     `launchDaemonSession`，因此嵌入子会话天然满足
     `childSessionId === childRunId`。

### 3. 运行期与历史统一投影

- **`DaemonService.listUnifiedSessions()`（`apps/cli/src/daemon-api.ts`）**：
  - 活跃 / 终态 `SessionRegistry` 条目与 `State.runs()`
    均以规范 UUID 关联去重（`seenIds.add(s.sessionId)` 且若 `s.runId` 存在亦加入
    `seenIds`）。
  - 对仅存于 `State.runs` 的历史记录（包括 Run 在建立 Session 前准备失败而写入的
    `status: "failed"` 记录），`mapRunRecordToUnifiedSession(record)` 直接输出
    `sessionId: record.id`、`runId: record.id`、`archived: true`。
- **`SystemConsoleService.buildCombinedRuns()` 与
  `resolveControlTarget()`（`apps/cli/src/system-console.ts`）**：
  - `activeRuns`、`SessionRegistry` 与 `State.runs`
    三方按同一规范 UUID 对齐：`ConsoleRunEntry.key` 统一为
    `run:${canonicalId}`（仅无 `runId` 的历史/独立 session 回退为
    `session:${canonicalId}`），`runId` 与 `sessionId`
    在同一运行全生命周期中保持一致；对于准备阶段失败未建立 Session 的历史 Run，`sessionId`
    仍为 `null` 或与历史查询键一致，不伪造活跃 `SessionReadOnlySnapshot`
    进程信息（`pid: null`、`processAlive: false`、`targetKind: "history"`）。
- **Run 在建立 Session 前失败的语义保证**：
  - 若 `handleRunPrepare()` 在解析目标/校验 Bundle/准备目录阶段失败，仅在
    `history === true` 且已确认 `appCid` 时写入一条 `status: "failed"` 的
    `RunRecord` 到 `state.sqlite` `runs` 表。
  - 绝不向 `SessionRegistry.sessions` 写入记录，也不计入 `activeSessions`
    或并发容量槽位（`pendingSessionStarts` 在 `finally` 中释放）。
  - 当调用 `session list --all`、`session show <uuid>` 或 Console `历史`
    视角时，该记录以历史失败条目可见，并支持对其补充排查便签（参见 Q2）。

---

## Q2：如何在全生命周期（含运行中、过渡态及已结束历史记录）统一维护 Note，与运行状态及关闭保护解耦并阻止写入或重建已删记录？

### 1. 可编辑准入准则：按“记录存在 + 调用方有权限”，不按运行状态

Note 的读写权限判断由 Daemon 统一执行，采用单一准入谓词：

```ts
type SessionRecordPresence =
  | {
      readonly exists: true;
      readonly canonicalId: string;
      readonly source: "session" | "active-run" | "history-run";
    }
  | { readonly exists: false };
```

解析与准入顺序（所有入口共用
`DaemonService.resolveCanonicalSessionOrRun(id)`）：

1. **调用方鉴权**：通过对应入口既有鉴权（Daemon HTTP 的 loopback
   `Host`/`Origin` + `Bearer` token；MCP 的 Daemon Bearer token；System
   Console 的受控宿主授权 `ConsoleGrant` 且具备 `edit-session-note` 权限）。
2. **规范 ID 解析与存在性确认**：
   - 步骤 A：查询
     `SessionRegistry.resolveSessionId(id)`（含规范 UUID 精确匹配与旧 `sN`
     别名映射）。命中即确认存在，覆盖全部 8 种 `SessionStatus`：
     - 运行中 / 过渡态：`starting`、`active`、`detached`、`closing`、`disconnected`
     - 终态：`finished`、`interrupted`、`crashed`
   - 步骤 B：查询 `DaemonService.activeRuns.get(id)`（覆盖刚通过
     `handleRunPrepare` 准备完成、尚未完成或无托管 Session 的活跃 Run）。
   - 步骤 C：查询 `State.resolveRunId(id)`（精确匹配或无歧义 ≥8 字符前缀匹配
     `runs` 表，覆盖已归档历史记录及建立 Session 前失败的 Run 记录）。
3. **显式删除拦截**：
   - 在每 ID 串行互斥锁内再次确认目标不在 `deletingSessionIds`
     中，且上述 A/B/C 至少一项仍为真。
   - 若目标不存在、或已被显式删除、或正在执行显式删除，**一律返回错误
     `SESSION_NOT_FOUND`（HTTP 404）**。
   - **硬不变量**：Note 写入路径**绝不**调用
     `State.saveRun()`、`SessionRegistry` 注册/创建方法或向 `sessions.json`
     插入任何条目，从代码结构上杜绝“写 Note 重建已删记录”。

### 2. 全生命周期状态矩阵

| 记录形态 / 状态                                       | 是否允许读 Note / 历史 | 是否允许设置 / 修改 / 清空 Note | 写 Note 对运行状态 / `endedAt` / 进程的影响 |
| ----------------------------------------------------- | ---------------------- | ------------------------------- | ------------------------------------------- |
| `starting`                                            | 允许                   | 允许                            | 无                                          |
| `active`                                              | 允许                   | 允许                            | 无（不刷新 `lastActivityAt`）               |
| `detached`                                            | 允许                   | 允许                            | 无（**不激活**为 `active`，不重置闲置计时） |
| `closing`                                             | 允许                   | 允许                            | 无（不中断、不延后关闭协商）                |
| `disconnected`                                        | 允许                   | 允许                            | 无（不尝试重连通道或探测/启动进程）         |
| `finished` / `interrupted` / `crashed`（仍在注册表）  | 允许                   | 允许                            | 无（不复活、不修改 `endedAt` / `reason`）   |
| 纯历史 `RunRecord`（仅存于 `State.runs`，含预检失败） | 允许                   | 允许                            | 无（不创建 Session，不修改 `runs` 表 JSON） |
| 不存在或已显式删除（`session rm` / `history rm` 后）  | 拒绝（404）            | 拒绝（404）                     | 拒绝写入，绝不重建记录、绝不留孤立事件      |

### 3. 严格解耦边界

Note 读写模块作为独立于 `SessionRegistry`
生命周期状态机的横向元数据服务运行，必须遵守以下刚性隔离约束：

- **不触发运行态副作用**：写 Note 不调用
  `activateSession()`、`touchSessionActivity()`、`ensureDownstreamConnected()`、`scheduleIdleTimer()`
  或任何 App MCP 工具 / IPC 帧。
- **不改写运行系统事实**：写 Note 只写 `state.sqlite` 的 `session_notes` 与
  `session_note_events` 两张表，不写 `runs` 表，不写 `sessions.json`，不修改
  `InternalSession.status`、`endedAt`、`updatedAt`、`outputCid`、`dirty`、`pendingDraft`、`reason`、`error`
  或 `eventSeq`。
  - 注：列表排序时间仍以运行态 `updatedAt` / `endedAt` / `openedAt`
    为准，修改旧历史记录的便签不会篡改其运行结束时间，也不会伪造“刚刚运行过”。
- **不参与关闭协商与脏数据保护**：
  - `SystemConsoleService` 的
    `computeControlVersion()`、`allowedCloseActions()`、`assessOutputGuard()`
    以及 `SessionRegistry.requestGracefulShutdown()` 均**不读取** `note`。
  - 便签内容（例如“可以关了”“已保存”）绝不会放宽未保存修改保护、关闭协商超时、或本地输出清理守卫。
- **不参与 Session 复用匹配**：
  - `ResolvedOpenTarget.reuseKey` 与 `findReusableSession()` 完全忽略 `note`。
- **与未来“显式封存不可变”语义的边界预留**：
  - 当前 `archived: true`
    仅表示“已移出活跃注册表、仅保留历史运行记录”，**不是**只读封存标记，因此允许自由维护便签。
  - 若未来引入显式“封存不可修改（sealed / immutable）”能力，必须在
    `RunRecord`（或专用表）上定义独立的 `sealedAt` / `immutable: true`
    字段，并在 Note 写入前置检查中返回独立错误码（例如 `SESSION_SEALED`，HTTP
    409/403），绝不复用 `archived` 或终态状态作为不可编辑条件。

---

## Q3：如何让人和 Agent 随时更新或清空便签，并通过最后更新时间与变更历史将人工注释与运行时系统事实清晰区分？

### 1. 统一对外数据模型

选用单调递增整数
`noteVersion`（而非模糊的布尔值或仅用时间戳）作为当前便签的确定版本标识，与事件表的最新序号
`seq` 严格相等：

```ts
export interface SessionNoteSnapshot {
  /** 当前便签正文（规范化后）；null 表示当前无便签（从未设置或已清空）。 */
  readonly note: string | null;
  /** 最后一次实际变更（设置、修改或清空）的 RFC3339 UTC 时间；从未写入过便签时为 null。 */
  readonly noteUpdatedAt: string | null;
  /** 单调递增版本号，等于最新事件 seq；从未写入过便签时为 0。 */
  readonly noteVersion: number;
}

export interface SessionNoteEvent {
  /** 同一 sessionId 内严格从 1 开始连续递增的事件序号（Daemon 在 SQLite 事务内分配）。 */
  readonly seq: number;
  /** Daemon 分配的 RFC3339 UTC 写入时间。 */
  readonly createdAt: string;
  /** 修改前值；首次设置时为 null。 */
  readonly previousNote: string | null;
  /** 修改后值；清空时为 null。 */
  readonly nextNote: string | null;
}
```

关键语义辨析：

- **从未设置过便签**：`note: null`、`noteUpdatedAt: null`、`noteVersion: 0`。
- **首次设置
  `"排查构建失败"`**：`note: "排查构建失败"`、`noteUpdatedAt: T1`、`noteVersion: 1`，追加事件
  `{ seq: 1, createdAt: T1, previousNote: null, nextNote: "排查构建失败" }`。
- **后续清空**：`note: null`、`noteUpdatedAt: T2`、`noteVersion: 2`，追加事件
  `{ seq: 2, createdAt: T2, previousNote: "排查构建失败", nextNote: null }`。
  - 保留 `noteVersion = 2` 与 `noteUpdatedAt = T2`
    有双重价值：一方面保证并发编辑乐观锁（基于版本 1 的过时写入必然触发冲突），另一方面保留完整审计轨迹（“曾在 T2 清空”），同时在
    `note === null` 时列表仍保持无便签的简洁展示。

### 2. 人与 Agent 的随时更新 / 清空工作流

- **Agent 工作流（MCP / HTTP）**：
  1. 调用 `session_list`（含 `includeArchived: true` 查看历史）或
     `session_inspect`，直接获得当前 `note`、`noteUpdatedAt` 与 `noteVersion`。
  2. 调用
     `session_note_set({ sessionId, note: "已确认输出可用于周报交接", expectedNoteVersion })`
     更新便签，或传入 `note: null` 清空便签。
  3. 需要溯源上下文或交接过程时，调用
     `session_note_history({ sessionId, limit, beforeSeq })` 查看按 `seq`
     排序的每次修改时间与修改前后值。
- **命令行用户工作流（CLI）**：
  - 查看当前便签：`ipab session list`（列表摘要列）/
    `ipab session show <id>`（独立 Note 区块，显示正文、最后更新时间与版本号）。
  - 更新 / 清空：`ipab session note <id> "排查结论：缺少依赖"` /
    `ipab session note <id> --clear`（可附加 `--expect-version <n>`
    进行跨命令严格 CAS）。
  - 查看变更历史：`ipab session note <id> --history [--limit N] [--before-seq SEQ]`。
- **图形界面用户工作流（System Console）**：
  - 列表视图（`SessionsView.tsx`）：仅在 `entry.note !== null`
    时在次级上下文行渲染单行截断便签摘要（附 `便签` 前缀与 `noteUpdatedAt`
    tooltip）；无便签时**完全保持既有应用名、来源路径与双状态徽章展示**，不添加“无便签”占位噪音。
  - 详情面板（`SessionInspector.tsx`）：在“这是什么工作”与“现在怎样”之间（或独立的
    `便签` 区块内）提供：
    - 明确的区段说明（`便签 · 人工 / Agent 注释，非系统运行状态`）；
    - 当前便签正文与独立标签 `便签更新于 <时间>`；
    - 随时可用的 `编辑便签` / `保存` / `清空` / `取消`
      交互（无论当前条目是进行中、需关注还是已结束历史均可用）；
    - 可展开的 `变更历史` 视图，逐条展示
      `#seq`、修改时间、`修改前 → 修改后`（含“设置 / 修改 / 清空”语义标注）及“加载更早记录”。

### 3. 人工注释与运行时系统事实的清晰区分规则

为防止事后补写便签被误判为运行时系统观测，三端（CLI / MCP /
Console）强制遵循以下信息分层规则：

1. **字段命名与结构分离**：
   - 运行时系统事实使用
     `status`、`reason`、`startedAt`、`endedAt`、`updatedAt`、`outputCid`、`dirty`、`pendingDraft`、`saved`、`error`。
   - 便签独立使用 `note`、`noteUpdatedAt`、`noteVersion`，永不混入
     `status`、`reason`、`error` 或 `RunRecord` 原始结构。
2. **时间戳显式区分**：
   - 当会话已结束且
     `noteUpdatedAt > endedAt`（事后补写结论）时，界面与 CLI 分别清晰展示
     `运行结束时间`（`endedAt`）与
     `便签更新时间`（`noteUpdatedAt`），避免误以为会话在 `noteUpdatedAt`
     时仍在运行。
3. **禁止渲染为安全关闭信号**：
   - Console 的双状态徽章（`deriveRuntimeStatus` 与
     `deriveSaveOutputStatus`）与关闭确认弹窗（`CloseConfirmDialog.tsx`）绝不根据
     `note`
     内容改变徽章色调、标签或关闭建议；便签区块不使用成功/安全绿徽章呈现。
4. **空便签零干扰**：
   - `note === null`
     时，列表视图保留原有应用名、关联内容标题、来源路径与运行状态；CLI
     `session show`
     仅在有便签或存在历史变更时突出显示便签信息（JSON 输出始终包含
     `note: null`、`noteUpdatedAt: null`、`noteVersion: 0` 以维持契约稳定）。

---

## Q4：如何使用 SQLite 保存当前 Note（含最后更新时间）和只追加的修改前后值事件，直接查询而非沿前序链查找？

### 1. 存储选址与 Schema 升级

复用 Daemon 既有的私有状态库 `state.sqlite`（`apps/cli/src/state.ts`，Node 内置
`node:sqlite` `DatabaseSync`，WAL + `synchronous=FULL` +
`busy_timeout=5000`），将 `STATE_SCHEMA_VERSION` 由 `2` 升级为 `3`。

- 不引入额外 SQLite 文件，不创建任何 JSONL 日志文件。
- 复用 `State`
  构造函数的快速打开路径（`PRAGMA user_version === STATE_SCHEMA_VERSION`）与迁移事务路径（`PRAGMA user_version < 3`
  时自动执行建表并原子更新 `PRAGMA user_version = 3`）。

### 2. 精确 DDL 与索引设计

```sql
-- 当前便签投影表：按规范 Session/Run UUID 直接 O(1) 读取
CREATE TABLE IF NOT EXISTS session_notes (
  session_id TEXT PRIMARY KEY,
  note TEXT,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1)
);

-- 只追加变更事件表：按 (session_id, seq) 复合主键聚簇存储，无链式前序指针
CREATE TABLE IF NOT EXISTS session_note_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  created_at TEXT NOT NULL,
  previous_note TEXT,
  next_note TEXT,
  PRIMARY KEY (session_id, seq)
);
```

关键设计说明：

1. **刻意不建立指向 `runs(id)` 的外键约束**：
   - 核对 `apps/cli/src/daemon-api.ts` 与 `apps/cli/src/history.ts`
     可知：活跃运行（`starting` / `active` / `detached` / `closing` /
     `disconnected`）在结束前尚未调用 `saveHistory()`，此时 `runs`
     表中**尚无对应行**；此外 `history.enabled = false` 的运行与缺少 `runId`
     的旧迁移会话也仅存在于 `SessionRegistry`。
   - 因此，记录存在性由 Daemon 在写前/删时统一基于
     `(SessionRegistry ∪ activeRuns ∪ State.runs)`
     强校验并配合每 ID 串行锁与显式删除事务清理来保证（详见
     [Supplemental.md Q6](./Supplemental.md#q6现有状态-sqlite-的连接迁移与事务机制如何复用便签写入如何协调并发编辑显式删除竞态运行结束并发及持久化失败)），而不在 SQLite 层绑定
     `REFERENCES runs(id)`。
2. **直接查询，无需回放事件或沿链回溯**：
   - **单条当前读取**：`SELECT note, updated_at, version FROM session_notes WHERE session_id = ?`
     —— 主键点查，O(1)。
   - **列表批量读取**：`SELECT session_id, note, updated_at, version FROM session_notes WHERE session_id IN (?, ...)`（或全表一次性加载构建
     `Map<string, SessionNoteSnapshot>`，按当前会话数规模为亚毫秒级），与
     `listUnifiedSessions()` / `buildCombinedRuns()` 直接关联。
   - **变更历史查询**：`PRIMARY KEY (session_id, seq)` 在 SQLite 中天然构建
     `(session_id, seq)` B-Tree 索引，支持：
     - 倒序分页（默认最新在前）：`SELECT seq, created_at, previous_note, next_note FROM session_note_events WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`
     - 正序分页（按时间/变更顺序）：`SELECT seq, created_at, previous_note, next_note FROM session_note_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
   - 不需要额外二级索引，不使用 `prev_event_id`
     链表，也不依赖可能发生时钟回拨或同毫秒碰撞的 `created_at` 排序。
3. **只追加与前后值完备性**：
   - 代码层仅暴露插入事件（`INSERT INTO session_note_events`）与随会话显式删除整组清理（`DELETE FROM session_note_events WHERE session_id = ?`），不提供任何
     `UPDATE` 或按 `seq` 单条 `DELETE` 方法。
   - 每条事件同时存储 `previous_note`（`TEXT | NULL`）与
     `next_note`（`TEXT | NULL`），单行即可无歧义解释：
     - `previous_note IS NULL AND next_note IS NOT NULL` → 首次/清空后重新设置；
     - `previous_note IS NOT NULL AND next_note IS NOT NULL` → 修改内容；
     - `previous_note IS NOT NULL AND next_note IS NULL` → 显式清空。

### 3. 原子写入事务流程

`State.setSessionNote()` 在 `this.transaction(() => { ... })`（内部为
`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`）中执行单次原子提交：

```ts
export interface SetSessionNoteResult {
  readonly sessionId: string;
  readonly note: string | null;
  readonly noteUpdatedAt: string | null;
  readonly noteVersion: number;
  readonly changed: boolean;
  readonly event: SessionNoteEvent | null;
}
```

事务内执行步骤（全同步 `DatabaseSync`，无 `await` 穿插）：

1. 读取当前行：`SELECT note, updated_at, version FROM session_notes WHERE session_id = ?`。
   - 未命中则
     `currentNote = null`、`currentUpdatedAt = null`、`currentVersion = 0`。
2. 校验乐观锁版本：若 `currentVersion !== expectedNoteVersion`，抛出
   `NOTE_VERSION_CONFLICT`（事务回滚，携带当前
   `{ currentNote, currentNoteUpdatedAt, currentNoteVersion }`）。
3. 判定同值幂等：若 `normalizedNote === currentNote`，直接返回
   `{ changed: false, event: null, ...current }`，不写 `session_notes`，不追加
   `session_note_events`。
4. 计算确定序号与时间：`nextVersion = currentVersion + 1`，`now = new Date().toISOString()`。
5. 原子更新当前值表：
   ```sql
   INSERT INTO session_notes (session_id, note, updated_at, version)
   VALUES (?, ?, ?, ?)
   ON CONFLICT(session_id) DO UPDATE SET
     note = excluded.note,
     updated_at = excluded.updated_at,
     version = excluded.version;
   ```
6. 原子追加事件表：
   ```sql
   INSERT INTO session_note_events (session_id, seq, created_at, previous_note, next_note)
   VALUES (?, ?, ?, ?, ?);
   ```
7. 提交事务并返回
   `{ changed: true, note: normalizedNote, noteUpdatedAt: now, noteVersion: nextVersion, event }`。任一步骤失败（包括 SQLite
   I/O 或约束错误）均触发 `ROLLBACK`，确保当前值表与事件表永不出现半提交分叉。

---

## 验收标准映射

| 需求验收标准                       | 对应设计章节                                                                                                                                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1：新建会话 `sessionId = runId` | 核心设计 Q1                                                                                                                                                                                                                                     |
| AC-2：旧编号与无 `runId` 记录迁移  | 补充设计 [Q5](./Supplemental.md#q5cli-注册独立嵌入和缺少-run-id-的旧记录如何获得一致身份旧编号链接及引用如何兼容迁移)                                                                                                                           |
| AC-3：全生命周期编辑与拒绝已删记录 | 核心设计 Q2、补充设计 [Q6](./Supplemental.md#q6现有状态-sqlite-的连接迁移与事务机制如何复用便签写入如何协调并发编辑显式删除竞态运行结束并发及持久化失败)                                                                                        |
| AC-4：与运行态及关闭保护完全解耦   | 核心设计 Q2、Q3                                                                                                                                                                                                                                 |
| AC-5：CLI / MCP / Console 一致展示 | 核心设计 Q3、补充设计 [Q7](./Supplemental.md#q7cli--http--mcp--console-的读写与历史契约如何保持一致同时保留现有权限和关闭保护)                                                                                                                  |
| AC-6：SQLite 确定顺序与前后值事件  | 核心设计 Q4、补充设计 [Q8](./Supplemental.md#q8note-的长度清空同值幂等事件查询边界及显式会话删除时的保留规则如何定义并验证)                                                                                                                     |
| AC-7：重启一致、并发冲突与失败回滚 | 核心设计 Q4、补充设计 [Q6](./Supplemental.md#q6现有状态-sqlite-的连接迁移与事务机制如何复用便签写入如何协调并发编辑显式删除竞态运行结束并发及持久化失败)                                                                                        |
| AC-8：既有调用、双入口与关闭无退化 | 核心设计 Q1–Q3、补充设计 [Q5](./Supplemental.md#q5cli-注册独立嵌入和缺少-run-id-的旧记录如何获得一致身份旧编号链接及引用如何兼容迁移)、[Q7](./Supplemental.md#q7cli--http--mcp--console-的读写与历史契约如何保持一致同时保留现有权限和关闭保护) |
