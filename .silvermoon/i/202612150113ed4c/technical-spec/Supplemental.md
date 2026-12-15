# 补充设计：迁移兼容、并发协调、全端契约与边界规则

> **Idea ID**：`202612150113ed4c`（`session-run-id-and-notes`）
>
> **状态**：`technical-spec` 补充设计（逐条回应
> [research-scope/Spec.md](../research-scope/Spec.md) 中 4 项 Agent 补充问题
> `Q5`–`Q8`），核心设计见 [Spec.md](./Spec.md)（`Q1`–`Q4`）。

---

## Q5：CLI 注册、独立嵌入和缺少 Run ID 的旧记录如何获得一致身份，旧编号、链接及引用如何兼容迁移？

### 1. 四类运行期入口的身份分配规则

| 入口场景                                                             | 规范 `sessionId` 来源                                                                                                                                  | `runId` 值             | 约束与防呆规则                                                                                                                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Daemon 托管 `open` / `exec`（`launchDaemonSession`）                 | `prepared.runId`（由 `handleRunPrepare` 生成的 UUID）                                                                                                  | `prepared.runId`       | 强制 `sessionId === runId`，绝不二次分配 `sN`。                                                                                                                                                        |
| 独立 / 嵌套嵌入会话（`spawnEmbedSession`）                           | `prepared.runId`（经同一 `prepareRun` → `launchDaemonSession` 链路）                                                                                   | `prepared.runId`       | `EmbedAttachment.parentSessionId`、`childSessionId`、`ephemeralLifecycle.ownerSessionId` 与 `childEmbedIds` 全部存放规范 UUID。                                                                        |
| CLI 通道注册（`registerCliChannelSession`）                          | `params.runId`（`handleRunChannelOpen` 必传）                                                                                                          | `params.runId`         | 若调用方显式传入 `params.sessionId` 且不等于 `params.runId`：若为旧式 `sN` 则忽略为兼容提示或拒绝；推荐严格要求省略或等于 `params.runId`。                                                             |
| CLI HTTP 注册（`POST /v1/sessions/register` / `registerCliSession`） | 1. 若传 `params.runId`：强制 `sessionId = params.runId`<br>2. 若未传 `runId` 但传有效 UUID `sessionId`：沿用之<br>3. 两者均未传：生成新 `randomUUID()` | `params.runId ?? null` | 不再调用 `allocateSessionId()`；未传 `runId` 时保持 `runId: null`，**绝不**在 `state.sqlite` `runs` 表中伪造虚假 `RunRecord`。若同时传入 `runId` 与不相等的 `sessionId`，返回 `400 VALIDATION_ERROR`。 |

核对现有调用方：

- `apps/cli/src/cli-daemon.ts` 的 `registerCliSession()` 已固定传入
  `runId: prepared.runId`，无需新增参数即可直接得到
  `sessionId === prepared.runId`。
- `apps/cli/src/daemon-api.ts` 的 `handleRunChannelOpen()` 已固定传入
  `runId`，自动收敛为 `sessionId === runId`。

### 2. `sessions.json` 持久化格式升级（`v: 1 / 2` → `v: 3`）

```ts
interface PersistedSessionRecordV3 {
  readonly sessionId: string; // 规范 UUID
  readonly legacySessionId?: string | null; // 从 v1/v2 迁移保留的旧编号（如 "s1"），仅用于兼容查找
  // ...既有字段（mode, origin, status, target, bundleCid, appCid, runId, readOnly, webUrl, mcpUrl, viewUri, pid, revision, checkpoints, openedAt, updatedAt, error, reason, endedAt, saved, outputCid）
}

interface PersistedSessionsFileV3 {
  readonly v: 3;
  // 移除 nextSessionNumber
  readonly sessions: readonly PersistedSessionRecordV3[];
}
```

### 3. `SessionRegistry.init()` 确定性迁移规则

当加载的 `sessions.json` 版本为 `v: 1` 或 `v: 2`
时，在执行既有重启状态收敛（alive 探测 /
Run 对账）的同时执行身份迁移，并在完成迁移后原子持久化为 `v: 3`：

1. **有 `runId` 的旧记录（如 `sessionId: "s3", runId: "<uuid>"`）**：
   - 规范 `sessionId` 直接迁移为
     `item.runId`（**绝不为已有 Run 重新生成新 UUID**，从而保留与 `state.sqlite`
     `runs`、日志目录 `logs/<runId>` 及保留持有 `holds` 的全部归属关系）。
   - 若 `item.sessionId !== item.runId`，设置
     `legacySessionId = item.sessionId`，并写入内存索引
     `legacyIdToCanonical.set(item.sessionId, item.runId)`。
   - **冲突防御**：若极少数异常文件中有多条旧记录指向同一 `runId`，保留
     `updatedAt` 较新（或状态更晚/非
     `starting`）的记录为规范条目，记录诊断日志并合并所有旧别名映射到同一
     `canonicalId`，不静默丢失记录。
2. **缺少 `runId` 的旧记录（`item.runId === null` 或未定义）**：
   - **绝不丢弃记录，绝不伪造 `RunRecord` 或运行结果**（迁移后仍保持
     `runId: null`）。
   - 若 `item.sessionId`
     本身已是合法 UUID（`/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`），直接沿用
     `sessionId = item.sessionId`，`legacySessionId = null`。
   - 若 `item.sessionId` 为旧式 `sN`（非 UUID），使用确定性 UUID 算法基于
     `SHA-256("ipab:legacy-session:v1:" + item.sessionId + ":" + (item.openedAt ?? ""))`
     派生 RFC 4122 格式 UUID（version 5 位 `0x50`、variant 位 `0x80`），记为规范
     `sessionId`，同时保留 `legacySessionId = item.sessionId` 并写入
     `legacyIdToCanonical`。
   - 选择确定性派生并持久化到 `v: 3` 的原因：即使同一份 `v: 2`
     文件在只读排查或重试启动时被再次读取，仍映射出完全一致的 UUID，且首次成功启动后即固化到
     `v: 3`。
3. **无法解析 / 字段损坏的旧记录**：
   - 维持既有 `SessionRegistryError("INVALID_SESSION_STATE", ...)`
     显式失败策略，**绝不静默跳过或清空 `sessions.json`**。
   - 若 `v: 3` 回写失败，`init()` 必须显式向上抛错，不进入半迁移运行态。

### 4. 旧编号、链接与嵌入引用的兼容解析

在 `SessionRegistry` 新增统一的规范解析方法：

```ts
resolveSessionId(idOrLegacy: string): string | null {
  if (this.sessions.has(idOrLegacy)) return idOrLegacy;
  const aliased = this.legacyIdToCanonical.get(idOrLegacy);
  if (aliased && this.sessions.has(aliased)) return aliased;
  for (const s of this.sessions.values()) {
    if (s.runId === idOrLegacy) return s.sessionId;
  }
  return null;
}
```

兼容覆盖面：

- **所有 `SessionRegistry`
  操作**：`requireSession()`、`getSessionDetail()`、`snapshotSession()`、`getSessionBrowserSnapshot()`、`verifySessionUiToken()`、`getSessionBrowserHostPath()`、`removeSession()`
  均先经过 `resolveSessionId()`；**所有返回值中的 `sessionId`
  均规范化为目标 UUID**。
- **Daemon HTTP（`/v1/sessions/:id/*`）与 CLI / MCP**：传入旧 `sN`
  时透明解析为对应的规范 UUID；若 `sN` 已被显式删除（`removeSession` 同时删除
  `legacyIdToCanonical` 中指向该规范 ID 的全部别名），立即返回
  `404 SESSION_NOT_FOUND`，不会误指其他对象。
- **浏览器宿主链接（`apps/cli/src/daemon-browser-host.ts`）**：
  - `/ui/sessions/:sessionId` 及子路由
    `/view`、`/status`、`/events`、`/rpc`、`/close`、`/embed*` 在解析路径段
    `:sessionId` 后调用 `registry.resolveSessionId(rawId)`。
  - 对于 `GET /ui/sessions/:legacyId?token=...`：当 `rawId !== canonicalId` 且
    `token` 校验通过时，返回 `302 Found` 重定向至
    `/ui/sessions/${encodeURIComponent(canonicalId)}?token=${encodeURIComponent(token)}`（使浏览器 Cookie
    `Path=/ui/sessions/<canonicalId>`
    与地址栏统一收敛到规范 UUID）；其他子路由直接使用解析后的 `canonicalId`。
- **嵌入式引用（`apps/cli/src/daemon-embed-session.ts`）**：
  - `embedOpen({ kind: "session", sessionId })` 先通过 `resolveSessionId()`
    解析目标子会话，返回的 `EmbedSessionHandle.childSessionId` 始终为规范 UUID。
  - `EmbedAttachment`
    仅存在于内存运行期，重启后重建；新建嵌入会话的父子引用均为规范 UUID。
- **Console 详情与列表**：`SystemConsoleService.resolveControlTarget()` 通过
  `ports.getSession(targetId)`（走 `resolveSessionId`）兼容旧 `sN` 查询，但
  `ConsoleRunEntry` 与 `SessionDetailResponse`
  始终展示规范 UUID（可选在技术详情区域补充只读 `legacySessionId`
  以便用户核对旧编号）。

---

## Q6：现有状态 SQLite 的连接、迁移与事务机制如何复用，便签写入如何协调并发编辑、显式删除竞态、运行结束并发及持久化失败？

### 1. 复用现有 `State` 连接、WAL 与迁移机制

直接复用 `apps/cli/src/state.ts` 中的 `State` 类单例（由 `DaemonService`
持有并通过 `openStateStorage()` 打开 `<stateDir>/state.sqlite`）：

- **连接与 PRAGMA**：继续使用 `node:sqlite` 的
  `DatabaseSync`、`PRAGMA busy_timeout=5000`、`PRAGMA synchronous=FULL` 以及
  `enableWal()` 重试切换 WAL。
- **Schema 迁移（`STATE_SCHEMA_VERSION = 3`）**：
  - 快速路径条件保持
    `schemaVersion === STATE_SCHEMA_VERSION && journal_mode === "wal"`（以及旧表清理检查）。
  - 对 `user_version < 3` 的现有数据库，自动进入慢路径：执行
    `CREATE TABLE IF NOT EXISTS session_notes (...)` 与
    `CREATE TABLE IF NOT EXISTS session_note_events (...)`（幂等建表，零数据破坏），随后在既有
    `this.transaction()` 内执行 `PRAGMA user_version = 3`。
- **事务原语**：复用 `State.transaction<T>(operation)`（`BEGIN IMMEDIATE` →
  `operation()` → `COMMIT` / 异常 `ROLLBACK`）。
  - `BEGIN IMMEDIATE`
    在写入开始即获取 RESERVED 写锁，避免两个并发连接同时持有 SHARED 读锁升级写锁时产生死锁（`SQLITE_BUSY`
    立即失败），确保版本号检查、当前值更新与事件追加在数据库层严格串行化。

### 2. 并发编辑控制：强制乐观锁（CAS）

为彻底消除多 Agent 或“人 + Agent”并发写便签时的静默覆盖：

- **写接口强制校验 `expectedNoteVersion`**：
  - Daemon HTTP `PUT /v1/sessions/:id/note`、MCP `session_note_set` 与 System
    Console `console_session_note_set` 均要求请求携带非负整数
    `expectedNoteVersion`（`0` 表示预期当前从未写过便签；`>= 1`
    表示预期当前版本号等于该值）。
  - 若 `State.setSessionNote()` 在 `BEGIN IMMEDIATE` 事务内检测到
    `currentVersion !== expectedNoteVersion`，立即回滚并抛出 `HostError`：
    - `code`: `"NOTE_VERSION_CONFLICT"`
    - `phase`: `"session"`
    - `exitCode`: `1`
    - HTTP 状态码：`409 Conflict`（在 `daemon-api.ts` 的 `errorToPayload()` 中将
      `"NOTE_VERSION_CONFLICT"` 映射至 `409`）
    - `details`:
      ```ts
      {
        sessionId: canonicalId,
        expectedNoteVersion,
        currentNoteVersion: currentVersion,
        currentNote: currentNote,
        currentNoteUpdatedAt: currentUpdatedAt,
      }
      ```
- **CLI 便捷路径的并发保护**：
  - 当用户显式传入 `--expect-version <n>` 时，CLI 直接将该版本传给 Daemon。
  - 当用户执行 `ipab session note <id> "正文"`（未传
    `--expect-version`）时，CLI 先调用 `GET /v1/sessions/:id/note` 读取当前
    `noteVersion`，再携带该 `expectedNoteVersion` 调用
    `PUT /v1/sessions/:id/note`。因此即便两条 CLI 命令并发执行，后落盘者依然会触发
    `409 NOTE_VERSION_CONFLICT` 报错并提示最新便签与版本，绝不静默覆盖。

### 3. 与显式删除的竞态协调

当前显式删除涉及异步 Store 释放（`removeHistory()` 在 `history.ts` 中需先执行
`store.recoverOwner` / `store.reconcile`，最后才在 `state.transaction()` 中调用
`state.deleteRun(id)`），如果不同步协调，可能出现“删除释放到一半时写入便签，或删除完成后落盘孤立事件”的竞态。

协调机制（在 `DaemonService` 统一封装）：

1. **每规范 ID 串行互斥 + 删除中集合**：
   - 在 `DaemonService` 维护
     `private readonly sessionNoteDeleteMutex = new KeyedMutex()` 与
     `private readonly deletingSessionIds = new Set<string>()`。
2. **显式删除流程（`handleSessionsRemove` / `handleRunsRemove` / Console
   `remove`）**：
   - 对每个目标解析出 `canonicalId`，先在
     `sessionNoteDeleteMutex.run(canonicalId, ...)` 内将 `canonicalId` 加入
     `deletingSessionIds`（若活跃会话不可删如 `SESSION_ACTIVE` /
     `SESSION_PROCESS_ALIVE`，直接报错并从 `deletingSessionIds` 移除）。
   - 执行 `sessionRegistry.removeSession(canonicalId)`（如有）与
     `removeHistory(this.state, [canonicalId], ...)`（如有）。
   - **原子清理便签**：
     - 当删除 `State.runs` 中的记录时，若 `sessionRegistry` 中已无对应
       `canonicalId` 的条目，在 `removeHistory` 最终 `state.transaction()`
       内原子执行：
       ```sql
       DELETE FROM runs WHERE id = ?;
       DELETE FROM session_notes WHERE session_id = ?;
       DELETE FROM session_note_events WHERE session_id = ?;
       -- 若有 hold 则同事务 DELETE FROM holds WHERE owner = ?
       ```
     - 当目标仅存在于 `SessionRegistry`（无 `runs` 记录）时，`removeSession()`
       成功后立即在 `state.transaction()` 内调用
       `state.deleteSessionNotes(canonicalId)` 删除 `session_notes` 与
       `session_note_events`。
     - 若删除因保留锁占用等原因失败并中止：仅在 `finally` 中撤销
       `deletingSessionIds.delete(canonicalId)`，未删记录及其便签均保持完整。
3. **便签写入流程（`DaemonService.setSessionNote`）**：
   - 解析 `canonicalId` 后，在 `sessionNoteDeleteMutex.run(canonicalId, ...)`
     内执行：
     1. 检查 `!this.deletingSessionIds.has(canonicalId)`；若正在删除，立即抛出
        `SESSION_NOT_FOUND`（404）。
     2. 再次校验记录存在于 `SessionRegistry`、`activeRuns` 或 `State.runs`
        之一；若已不存在，抛出 `SESSION_NOT_FOUND`（404）。
     3. 同步执行
        `this.state.setSessionNote(canonicalId, normalizedNote, expectedNoteVersion)`。
   - **结果保证**：由于删除与写入对同一 `canonicalId` 严格互斥（且异步释放期有
     `deletingSessionIds`
     墓碑拦截），绝不可能向已删或删除中的会话写入便签、重建记录或留下孤立事件。

### 4. 与运行结束的并发协调

运行结束时（`handleRunFinish` / `handleRunCancel` → `saveHistory` →
`activeRuns.delete(runId)` → `SessionRegistry.setStatus(terminal)`）：

- **无可见性空窗**：`DaemonService` 必须确保 `saveHistory()`（若
  `history=true`）完成后才从 `activeRuns` 删除该 `runId`，且托管会话仍保留在
  `SessionRegistry` 直到显式
  `session rm`。因此运行结束瞬间不会出现目标短暂“消失”导致合法便签写入误报 404 的窗口。
- **互不阻塞、互不篡改**：`setSessionNote` 不等待进程退出或关闭协商，也不修改
  `runs` 表或 `SessionRegistry` 中的
  `status`、`endedAt`、`outputCid`；运行结束也不触碰 `session_notes` 或
  `session_note_events`。两者并发发生时，最终既保留真实运行结果，又完整提交便签事件。

### 5. SQLite 持久化失败处理

- **事务全回滚**：`State.transaction()` 捕获任何异常（磁盘满 `SQLITE_FULL`、只读
  `SQLITE_READONLY`、I/O 错误 `SQLITE_IOERR`、超 `busy_timeout` 的
  `SQLITE_BUSY`）时执行
  `ROLLBACK`（若回滚本身因连接异常报错则记录诊断并抛出原始写错误）。
- **零内存分叉**：`SessionRegistry` 不在 `InternalSession`
  中保存一份易漂移的权威 `note` 副本；所有读接口均直接从 `state.sqlite`
  `session_notes` 投影当前值。因此持久化失败后内存与磁盘天然一致。
- **诚实错误响应**：将 SQLite 写入失败包装为
  `HostError("Failed to persist session note: ...", 1, "NOTE_PERSIST_FAILED", "session")`：
  - Daemon HTTP 返回 `500 Internal Server Error`（或 `SQLITE_BUSY` 映射
    `503 Service Unavailable`），绝不返回 `2xx`；
  - MCP 返回 `isError: true`；
  - CLI 以非 0 退出码退出并输出 stderr 错误；
  - System Console 展示错误提示并保留用户输入框中的草稿文本供重试。

---

## Q7：CLI / HTTP / MCP / Console 的读写与历史契约如何保持一致，同时保留现有权限和关闭保护？

### 1. 统一扩展既有读接口字段

所有返回 Session 摘要或详情的接口统一附加 `SessionNoteSnapshot` 三个顶层字段：

```ts
readonly note: string | null;
readonly noteUpdatedAt: string | null;
readonly noteVersion: number;
```

覆盖位置：

- `GET /v1/sessions`（`listUnifiedSessions` 的每条记录）
- `GET /v1/sessions/:id`（`inspectUnifiedSession` 的 `session` 对象）
- MCP `session_list` 与 `session_inspect`（直接透传 `sessionListUnified` /
  `sessionInspectUnified`）
- System Console `ConsoleRunEntry`（`console_runs`）与
  `SessionDetailResponse.session`（`console_session`）

### 2. Daemon HTTP API（`apps/cli/src/daemon-api.ts`）

均挂载于现有 `/v1/sessions/:id/*` 鉴权管道之下，**原封不动复用**
`apps/cli/src/daemon.ts` 的 `allowedLoopbackHost`、`allowedLoopbackOrigin` 与
`bearerMatches` 校验：

1. **`GET /v1/sessions/:id/note`**
   - 响应 `200 OK`：
     ```json
     {
       "sessionId": "<canonical-uuid>",
       "note": "排查结论：已复现",
       "noteUpdatedAt": "2026-12-15T01:30:00.000Z",
       "noteVersion": 2
     }
     ```
   - 错误：`404 SESSION_NOT_FOUND`、`400 AMBIGUOUS_SESSION_ID`。

2. **`PUT /v1/sessions/:id/note`**
   - 请求体：
     ```json
     {
       "note": "更新后的交接说明（传 null 表示清空）",
       "expectedNoteVersion": 2
     }
     ```
   - 响应 `200 OK`：
     ```json
     {
       "sessionId": "<canonical-uuid>",
       "note": "更新后的交接说明（传 null 表示清空）",
       "noteUpdatedAt": "2026-12-15T01:35:00.000Z",
       "noteVersion": 3,
       "changed": true,
       "event": {
         "seq": 3,
         "createdAt": "2026-12-15T01:35:00.000Z",
         "previousNote": "排查结论：已复现",
         "nextNote": "更新后的交接说明（传 null 表示清空）"
       }
     }
     ```
     （同值幂等时 `changed: false`、`event: null`，`noteUpdatedAt` 与
     `noteVersion` 保持不变。）
   - 错误：`400 VALIDATION_ERROR` /
     `NOTE_TOO_LONG`、`404 SESSION_NOT_FOUND`、`409 NOTE_VERSION_CONFLICT`（`details`
     含最新
     `currentNote`、`currentNoteUpdatedAt`、`currentNoteVersion`）、`500/503 NOTE_PERSIST_FAILED`。

3. **`GET /v1/sessions/:id/note/history`**
   - 查询参数：`limit`（默认 `50`，范围 `1..200`）、`order`（`"desc"` 默认 |
     `"asc"`）、`beforeSeq`（正整数，仅用于
     `order=desc`）、`afterSeq`（非负整数，仅用于 `order=asc`）。
   - 响应 `200 OK`：
     ```json
     {
       "sessionId": "<canonical-uuid>",
       "note": "更新后的交接说明",
       "noteUpdatedAt": "2026-12-15T01:35:00.000Z",
       "noteVersion": 3,
       "totalEvents": 3,
       "order": "desc",
       "events": [
         {
           "seq": 3,
           "createdAt": "2026-12-15T01:35:00.000Z",
           "previousNote": "排查结论：已复现",
           "nextNote": "更新后的交接说明"
         }
       ],
       "nextCursorSeq": 2
     }
     ```
   - 错误：`400 VALIDATION_ERROR`、`404 SESSION_NOT_FOUND`。

### 3. `DaemonClient`（`apps/cli/src/daemon-client.ts`）

在 `client.sessions` 下新增三个强类型方法：

- `noteGet(sessionId: string, options?: DaemonRequestOptions): Promise<SessionNoteResponse>`
- `noteSet(sessionId: string, params: { note: string | null; expectedNoteVersion: number }, options?: DaemonRequestOptions): Promise<SetSessionNoteResult>`
- `noteHistory(sessionId: string, params?: { limit?: number; order?: "desc" | "asc"; beforeSeq?: number; afterSeq?: number }, options?: DaemonRequestOptions): Promise<SessionNoteHistoryResponse>`

### 4. CLI 契约（`apps/cli/src/cli-spec.ts` & `apps/cli/src/cli.ts`）

新增子命令 **`ipab session note`** 并增强 `session list` / `session show`：

```text
ipab session note SESSION_ID [NOTE_TEXT] [--clear] [--expect-version N]
ipab session note SESSION_ID --history [--limit N] [--order asc|desc] [--before-seq SEQ | --after-seq SEQ]
```

行为规范：

- **仅查当前便签**：`ipab session note <id>`（无 `NOTE_TEXT`、无 `--clear`、无
  `--history`）→ 调用
  `noteGet`，人类可读输出当前便签、最后更新时间与版本号（无便签输出
  `No note set (version: 0).`）；`--json` 返回完整 JSON。
- **设置 / 修改便签**：`ipab session note <id> "text"` → 互斥校验（不能同时传
  `--clear` 或 `--history`）；若未传 `--expect-version`，先 `noteGet` 获取
  `noteVersion` 再调用 `noteSet`；支持 `--expect-version <n>` 严格 CAS。
- **清空便签**：`ipab session note <id> --clear [--expect-version N]` → 提交
  `note: null`。
- **查看历史**：`ipab session note <id> --history [...]` → 调用
  `noteHistory`，表格/条目展示 `SEQ`、`TIME`、`BEFORE`、`AFTER` 及翻页提示
  `--before-seq <nextCursorSeq>`；`--json` 返回完整 JSON。
- **`ipab session list`**：在表格末尾增加 `NOTE`
  列（单行压缩截断至 40 字符，无便签显示 `-`）；`--json` 包含
  `note`、`noteUpdatedAt`、`noteVersion`。
- **`ipab session show <id>`**：在基本信息后独立渲染 `Note` 字段与
  `Note Updated At`、`Note Version`（与 `Status`、`Ended At`、`Run`
  区块明确分离）；无便签时不添加多余噪音行（`--json` 完整包含三字段）。

### 5. Daemon MCP 工具契约（`apps/cli/src/daemon-mcp.ts`）

在 `DAEMON_STATIC_TOOLS` 中新增两个静态工具，并由 `DaemonMcpBackend`
注入实现（直接委托 `DaemonService`）：

1. **`session_note_set`**
   - `inputSchema`：
     - `sessionId: string`（必填，规范 UUID 或兼容旧 ID）
     - `note: string | null`（必填，`null` 表示清空）
     - `expectedNoteVersion: integer >= 0`（必填，乐观锁版本；从未写过便签时传
       `0`）
   - `annotations`:
     `{ readOnlyHint: false, destructiveHint: false, idempotentHint: true }`
   - 冲突 / 不存在 / 超长时返回标准 `isError: true` 且 `structuredContent` 保留
     `code` 与
     `details`（含冲突时的最新便签与版本号），便于 Agent 自动合并重试。
2. **`session_note_history`**
   - `inputSchema`：
     - `sessionId: string`（必填）
     - `limit?: integer`（`1..200`，默认 `50`）
     - `order?: "desc" | "asc"`（默认 `"desc"`）
     - `beforeSeq?: integer >= 1`
     - `afterSeq?: integer >= 0`
   - `annotations`: `{ readOnlyHint: true }`
3. **`session_list` / `session_inspect`**：
   - 更新工具描述中的示例 ID（由 `e.g. s1` 更新为规范 Run/Session
     UUID，同时注明兼容旧 ID），并在 `structuredContent` 中包含
     `note`、`noteUpdatedAt`、`noteVersion`。

### 6. System Console 全链路契约

System Console 以受信任内置 IPAB App 形态运行，需保持最小权限分层：

1. **宿主权限与 IPC（`apps/cli/src/system-console.ts`、`context.ts`、`ipc.ts`、`daemon-api.ts`）**：
   - 扩展
     `ConsolePermission = "observe" | "close-session" | "embed-session" | "edit-session-note"`；仅授予受信任的内置
     `builtin://console`（绝不向第三方 App 暴露）。
   - **读取历史**：在 `ALLOWED_QUERY_KINDS` 中新增 `"sessionNoteHistory"`（校验
     `"observe"` 权限），入参
     `{ kind: "sessionNoteHistory", sessionId, limit?, order?, beforeSeq?, afterSeq? }`。
   - **编辑便签**：新增宿主方法
     `SystemConsoleService.setSessionNote(grant, rawRequest, signal)`（校验
     `"edit-session-note"` 权限），经 `context.systemConsole.setSessionNote` ↔
     IPC `consoleSetSessionNote` ↔ `DaemonService.setSessionNote()` 执行。
   - **关闭保护零改动**：`closePreview`、`closeCommit`、`computeControlVersion`、`assessOutputGuard`
     与 `CloseConfirmDialog.tsx` 均不依赖或修改 Note。
2. **Console MCP App 服务端（`bundles/system-console/src/server/host.ts` &
   `app.ts`）**：
   - `SystemConsoleHostPort` 新增 `setSessionNote(request, options?)`。
   - 新增两个 Console App 工具：
     - `console_session_note_set`（`visibility: ["app"]` 或
       `["model", "app"]`，`readOnlyHint: false`，透传
       `{ sessionId, note, expectedNoteVersion }` 并保留结构化冲突错误
       `NOTE_VERSION_CONFLICT` + `details`）
     - `console_session_note_history`（`readOnlyHint: true`，透传
       `{ sessionId, limit?, order?, beforeSeq?, afterSeq? }`）
3. **前端模型与界面（`bundles/system-console/src/shared/` &
   `src/web/mcp-view.tsx`）**：
   - `ConsoleClientPort` 与 `createMcpConsoleClient` 新增 `setSessionNote` 与
     `sessionNoteHistory`。
   - `RunEntry` 与 `SessionDetailResponse["session"]` 新增
     `note`、`noteUpdatedAt`、`noteVersion`。
   - `SessionsView.tsx`：
     - 本地搜索 `matchesSessionQuery()` 可选匹配
       `entry.note`（方便用户按便签关键词筛选当前已载入列表，不影响服务端复用逻辑）。
     - 仅当 `entry.note !== null`
       时在列表项显示简洁单行便签摘要；无便签保持原样。
   - `SessionInspector.tsx`：
     - 新增独立 `便签` 区块（简体中文与全界面保持一致）：
       - 副标题标注 `人工 / Agent 注释 · 非系统运行状态`；
       - 展示当前便签正文与 `便签更新于 <时间>`（独立于 `运行结束时间` /
         `运行状态` / `保存与成果`）；
       - 按钮简洁统一：`编辑`（进入编辑态）、`保存`、`清空`、`取消`、`变更历史`；
       - 发生 `NOTE_VERSION_CONFLICT`
         时：保留用户输入草稿不丢失，在编辑区上方展示冲突提示（含服务端最新便签与更新时间），提供
         `加载最新` 与 `以新版本覆盖保存` 两个明确操作；
       - `变更历史` 折叠面板按倒序展示
         `#seq`、修改时间、操作语义（设置 / 修改 / 清空）与修改前后值，并在
         `nextCursorSeq !== null` 时提供 `加载更多` 按钮。

---

## Q8：Note 的长度、清空、同值幂等、事件查询边界及显式会话删除时的保留规则如何定义并验证？

### 1. 输入校验与规范化规则

在 `apps/cli/src/session-note.ts`（或 `state.ts`
辅助纯函数）定义唯一权威校验函数
`normalizeSessionNote(raw: unknown): string | null`，所有入口（HTTP / MCP /
Console）统一复用：

| 校验项         | 规范规则                                                                                                                                            | 失败错误码（HTTP）       |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 类型           | 必须为 `string` 或 `null`；`undefined` / 数字 / 对象 / 数组一律拒绝                                                                                 | `VALIDATION_ERROR` (400) |
| 控制字符       | 禁止 `U+0000` 及非法 C0/DEL 控制字符（`[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]`）；允许 `\t`（`U+0009`）、`\n`（`U+000A`）、`\r`（`U+000D`） | `VALIDATION_ERROR` (400) |
| 换行规范化     | 将 `\r\n` 与孤立 `\r` 统一规范化为 `\n`                                                                                                             | —                        |
| 首尾空白与清空 | 执行 `.trim()`；若结果为空字符串 `""`，规范化为 `null`（等同显式清空，不存入纯空白便签）                                                            | —                        |
| 长度上限       | 规范化后同时满足：Unicode 码点数（`Array.from(trimmed).length`）`<= 4096` **且** UTF-8 字节数（`Buffer.byteLength(trimmed, "utf8")`）`<= 16384`     | `NOTE_TOO_LONG` (400)    |

选型理由：4,096 个 Unicode 码点足够容纳多段落排查结论、交接清单与关键 CID 引用，同时与人类感知字数一致；16,384 字节上限封顶 4 字节 UTF-8 字符的最坏体积，避免超大文本拖慢 SQLite 事务、列表投影或 MCP 上下文窗口。

### 2. 同值幂等规则

在验证调用方权限、记录存在性以及 `expectedNoteVersion === currentVersion`
**之后**比较 `normalizedNote === currentNote`：

- **包含全部同值场景**：
  - `"A"` → `"A"`（含换行/首尾空白规范化后等价于 `"A"`，如 `"  A\r\n"` →
    `"A"`）；
  - `null` → `null`（对从未设置或已清空的会话再次清空，或提交纯空白字符串）。
- **幂等行为**：
  - 不执行 `INSERT` / `UPDATE`；
  - **不追加** `session_note_events` 行；
  - `noteUpdatedAt` 与 `noteVersion` **保持原值不变**；
  - 返回 `200 OK`，`changed: false`，`event: null`。
- **为何在同值短路之前校验 `expectedNoteVersion`**：
  - 若调用方持有过期版本（例如基于 v1 发出请求而库内已演进至 v2），即便目标文本恰好与 v2 一致，仍返回
    `409 NOTE_VERSION_CONFLICT`，维持乐观锁语义的严格一致性，避免调用方基于过时认知误以为中间未发生变更。

### 3. 事件历史查询边界

| 参数        | 类型与范围          | 默认值   | 边界与校验规则                                                                                                                                                             |
| ----------- | ------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `order`     | `"desc" \| "asc"`   | `"desc"` | 其他值返回 `400 VALIDATION_ERROR`                                                                                                                                          |
| `limit`     | 正整数 `1..200`     | `50`     | 非整数、`<= 0` 或 `> 200` 返回 `400 VALIDATION_ERROR`                                                                                                                      |
| `beforeSeq` | 正整数 `>= 1`       | 未设置   | 仅允许与 `order="desc"` 搭配；与 `order="asc"` 或 `afterSeq` 同时传入返回 `400 VALIDATION_ERROR`。条件 `seq < beforeSeq`                                                   |
| `afterSeq`  | 非负整数 `>= 0`     | 未设置   | 仅允许与 `order="asc"` 搭配；与 `order="desc"` 或 `beforeSeq` 同时传入返回 `400 VALIDATION_ERROR`。条件 `seq > afterSeq`                                                   |
| 游标判定    | `LIMIT (limit + 1)` | —        | 多取 1 条判断是否存在下一页；若存在，截断至 `limit` 条并返回 `nextCursorSeq = page.at(-1).seq`，否则 `nextCursorSeq = null`。无事件时返回 `events: []`、`totalEvents: 0`。 |

### 4. 保留与显式删除清理规则

| 事件                                                                                                 | `session_notes` & `session_note_events` 处置                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 正常关闭（`session close`）、强制终止（`session kill`）                                              | **保留**（不冻结、不删除）                                                                                                                                                                                   |
| 闲置超时关闭、App 异常退出/崩溃、Daemon 正常重启                                                     | **保留**（持久化于 `state.sqlite`，重启后立即可读可写）                                                                                                                                                      |
| 显式删除会话（`ipab session rm` / `POST /v1/sessions/rm` / Console `remove` / `remove-with-output`） | 删除 Session 与对应 Run 记录后，**同事务彻底清理**该规范 ID 的 `session_notes` 与 `session_note_events`                                                                                                      |
| 显式删除历史运行（`ipab history rm` / `POST /v1/runs/remove`）                                       | 若 `SessionRegistry` 中已无对应 `canonicalId` 的保留记录，**同事务清理** `session_notes` 与 `session_note_events`；若 `SessionRegistry` 仍保留终态记录，则待其显式删除时再清理，避免出现“记录尚在而便签突失” |
| 批量/定时保留策略清理（若既有历史清理删除某 `RunRecord`）                                            | 复用 `deleteRun` 事务清理路径，与 Run 保留周期保持一致，不引入无限保留承诺                                                                                                                                   |

### 5. 核心验证矩阵

实现阶段须在现有测试体系（`apps/cli` 与 `bundles/system-console`
的 Vitest 套件）覆盖以下聚焦回归用例：

1. **身份统一与迁移**：
   - `open` / `exec` / `embed` 新建会话满足
     `sessionId === runId`，运行期到历史视图 ID 不变，无 `sN` 分配；
   - `prepareRun` 失败仅留失败 Run 历史、不创建活跃 Session；
   - `sessions.json` v1/v2 → v3 迁移（含带 `runId` 的 `sN`、缺少 `runId` 的
     `sN`、损坏记录报错、旧 `sN` 查找与 `/ui/sessions/sN` 重定向）。
2. **全生命周期编辑与解耦**：
   - 遍历
     `starting`、`active`、`detached`、`closing`、`disconnected`、`finished`、`interrupted`、`crashed`
     与纯历史 Run 均成功设置/修改/清空 Note；
   - 验证写 Note 不激活 `detached`、不修改
     `endedAt`/`status`/`outputCid`、不重置闲置计时器、不绕过脏保护或关闭协商；
   - 验证不存在 ID 与 `session rm` 后 ID 写 Note 均返回 `404`
     且不重建记录、不写事件。
3. **SQLite 持久化、并发与故障**：
   - `STATE_SCHEMA_VERSION` 2 → 3 无损迁移与重启后当前值/历史完整恢复；
   - 并发写入触发 `409 NOTE_VERSION_CONFLICT` 并携带最新快照；
   - 写入与 `session rm` 并发竞态下绝不留下孤立
     `session_notes`/`session_note_events`；
   - 写入与运行结束并发均不丢数据；
   - 注入 SQLite 写入失败（通过 `State` 构造函数的
     `wrapDb`）验证事务全回滚、无半提交、响应非 2xx。
4. **输入边界、幂等与全端一致**：
   - 空串/纯空白规范化为清空、`4096` 码点 / `16384`
     字节边界、控制字符拒绝、`\r\n` 规范化；
   - 同值重复写入与重复清空不追加事件且不改 `noteUpdatedAt`/`noteVersion`；
   - 历史正/倒序分页与非法参数校验；
   - CLI / HTTP / MCP / System Console 四端读写、历史与冲突恢复端到端一致。
