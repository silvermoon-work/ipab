# `auto-03-prepare-run-failure-no-live-session`：`prepareRun` 失败不虚构活跃会话

- **用例 ID**：`auto-03-prepare-run-failure-no-live-session`
- **分类**：实现测试（自动化）— 统一 Run / Session 身份与旧编号兼容迁移
- **映射验收 / 设计**：`AC-1`、`AC-3` / `Q1`、`Q2`
- **目标测试套件**：`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/system-console.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中初始化 `DaemonService`、`SessionRegistry`、`State` 与
   `SystemConsoleService`。
2. 构造两类 `handleRunPrepare` 失败夹具：
   - 场景 A：`history: true`，已解析出有效
     `appCid`，但在目录/运行时准备阶段注入失败异常，记录本次生成的
     `failedRunId`；
   - 场景 B：`history: false`（或尚未解析出 `appCid` 即目标解析失败）导致
     `prepareRun` 抛错。

## 操作步骤

1. 在调用场景 A 前记录 `SessionRegistry`
   的活跃会话数与并发容量槽位（`pendingSessionStarts` / `activeSessions`）。
2. 触发场景 A 的 `openSession` / `handleRunPrepare` 失败路径，捕获返回错误。
3. 检查 `SessionRegistry` 内存与 `sessions.json`、并发容量槽位是否已释放，并查询
   `state.sqlite` `runs` 表。
4. 依次调用
   `DaemonService.listUnifiedSessions({ includeArchived: true })`、`inspectUnifiedSession(failedRunId)`
   与 `SystemConsoleService.buildCombinedRuns()`。
5. 通过
   `PUT /v1/sessions/${failedRunId}/note`（`{ note: "排查：缺少依赖包", expectedNoteVersion: 0 }`）与
   `GET /v1/sessions/${failedRunId}/note/history` 对该失败历史记录维护便签。
6. 触发场景 B 的 `prepareRun` 失败路径，检查 `SessionRegistry` 与 `State.runs`。

## 预期结果

1. 场景 A 失败后，`SessionRegistry` 中**不存在** `failedRunId`
   对应条目，`sessions.json` 未写入该记录，且 `pendingSessionStarts` 已在
   `finally` 中归零、容量槽位完全释放（后续正常 `open` 不受容量泄漏影响）。
2. `state.sqlite` `runs` 表存在 `id === failedRunId` 且 `status === "failed"`
   的历史 `RunRecord`。
3. `listUnifiedSessions({ includeArchived: true })` 与
   `inspectUnifiedSession(failedRunId)`
   均包含该记录：`sessionId === failedRunId`、`runId === failedRunId`、`archived === true`、`status === "failed"`。
4. `SystemConsoleService.buildCombinedRuns()`
   中该条目呈现为历史记录：`key === "run:" + failedRunId`、`targetKind === "history"`、`pid === null`、`processAlive === false`，不伪造活跃
   `SessionReadOnlySnapshot`。
5. 步骤 5 写便签返回
   `200 OK`（`note: "排查：缺少依赖包"`、`noteVersion: 1`、`changed: true`），历史查询返回
   `seq: 1` 事件；且 `SessionRegistry` 仍无活跃条目、`runs` 表原
   `status: "failed"` JSON 未被修改。
6. 场景 B 失败后，既不向 `SessionRegistry` 写入会话，也不向 `runs`
   表写入记录，容量槽位同样完全释放。
