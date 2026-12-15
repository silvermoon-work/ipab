# `auto-01-open-exec-embed-unified-uuid`：`open` / `exec` / 嵌入会话统一沿用 Run UUID

- **用例 ID**：`auto-01-open-exec-embed-unified-uuid`
- **分类**：实现测试（自动化）— 统一 Run / Session 身份与旧编号兼容迁移
- **映射验收 / 设计**：`AC-1` / `Q1`、`Q5`
- **目标测试套件**：`apps/cli/test/daemon-session-registry.test.ts`、`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中初始化空 `State`（`state.sqlite`）与
   `SessionRegistry`（无预存 `sessions.json`），挂载可控 `runHost.prepareRun`
   与受管 App 启动桩。
2. 准备 3 个合法 RFC 4122 UUID：`openRunId`、`execRunId` 与
   `embedChildRunId`（或由 `handleRunPrepare` 生成 `randomUUID()`）。

## 操作步骤

1. 通过 `openSession`（模式 `open`）创建托管会话，记录返回的
   `sessionId`、`runId`、浏览器宿主路径 `getSessionBrowserHostPath(sessionId)`
   以及持久化后的 `sessions.json` 内容。
2. 通过 `execSession`（模式 `exec`）创建第二个托管会话，记录其 `sessionId` 与
   `runId`。
3. 在 `open` 会话作为父会话的前提下，调用 `spawnEmbedSession`
   创建嵌入子会话，检查返回的 `EmbedSessionHandle`、父子
   `EmbedAttachment`（`parentSessionId`、`childSessionId`、`ephemeralLifecycle.ownerSessionId`、`childEmbedIds`）与注册表条目。
4. 结束 `open` 会话并执行 `handleRunFinish` 写入 `State.runs` 后，分别调用
   `DaemonService.listUnifiedSessions()`、`inspectUnifiedSession(openRunId)` 与
   `SystemConsoleService.buildCombinedRuns()`，核对运行期与历史期 ID。
5. 构造冲突夹具：使用与仍在活跃注册表中的 `openRunId` 相同的 `prepared.runId`
   再次调用 `SessionRegistry.launchDaemonSession(...)`。

## 预期结果

1. `open` 会话满足 `sessionId === openRunId` 且
   `runId === openRunId`，浏览器宿主路径为 `/ui/sessions/${openRunId}`；`exec`
   会话满足 `sessionId === execRunId` 且 `runId === execRunId`；全程未生成任何
   `s1`/`s2` 形式编号。
2. 持久化文件 `sessions.json` 版本为 `v: 3`，顶层**不包含** `nextSessionNumber`
   字段，且各条目 `sessionId` 均为对应 UUID。
3. 嵌入子会话满足 `childSessionId === embedChildRunId` 且
   `childRunId === embedChildRunId`；`EmbedAttachment.parentSessionId === openRunId`、`childSessionId === embedChildRunId`、`ephemeralLifecycle.ownerSessionId === openRunId`，父会话
   `childEmbedIds` 仅引用规范 UUID。
4. `open` 运行结束进入历史后，`listUnifiedSessions()` 与
   `inspectUnifiedSession(openRunId)` 返回同一规范
   `sessionId === openRunId`、`runId === openRunId`（无分裂为两条记录）；`SystemConsoleService.buildCombinedRuns()`
   中对应条目 `key === "run:" + openRunId`。
5. 步骤 5 抛出 `SessionRegistryError`，其
   `code === "SESSION_ID_CONFLICT"`，**不**静默重分配新编号，也不覆盖既有活跃会话。
