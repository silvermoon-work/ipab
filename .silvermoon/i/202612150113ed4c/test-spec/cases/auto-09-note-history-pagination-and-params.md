# `auto-09-note-history-pagination-and-params`：便签变更历史正/倒序分页与参数校验

- **用例 ID**：`auto-09-note-history-pagination-and-params`
- **分类**：实现测试（自动化）— SQLite 持久化模型、输入规范化与历史查询
- **映射验收 / 设计**：`AC-5`、`AC-6` / `Q4`、`Q7`、`Q8`
- **目标测试套件**：`apps/cli/test/state-storage.test.ts`、`apps/cli/test/daemon-api.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中初始化 `DaemonService` 与 `State`，创建两个合法会话：
   - `sidEmpty`：从未写入过便签（`noteVersion = 0`）；
   - `sidMulti`：依次写入 5 次变更（`seq = 1..5`，含设置、修改、清空、再设置、再修改）；
   - `sidOther`：写入 2 次变更，用于验证按 `session_id` 严格隔离不串数据。

## 操作步骤

1. **无事件会话查询**：调用 `GET /v1/sessions/${sidEmpty}/note/history`。
2. **默认参数查询**：调用
   `GET /v1/sessions/${sidMulti}/note/history`（不传查询参数）。
3. **倒序分页（`order=desc` + `limit=2` + `beforeSeq`）**：
   - 第 1 页：`GET /v1/sessions/${sidMulti}/note/history?order=desc&limit=2`；
   - 第 2 页：使用第 1 页 `nextCursorSeq` 作为 `beforeSeq` 请求；
   - 第 3 页：使用第 2 页 `nextCursorSeq` 作为 `beforeSeq` 请求；
   - 边界测试：`beforeSeq=1` 请求空页。
4. **正序分页（`order=asc` + `limit=2` + `afterSeq`）**：
   - 第 1 页：`GET /v1/sessions/${sidMulti}/note/history?order=asc&limit=2&afterSeq=0`；
   - 第 2 页：使用第 1 页 `nextCursorSeq` 作为 `afterSeq` 请求；
   - 第 3 页：使用第 2 页 `nextCursorSeq` 作为 `afterSeq` 请求。
5. **恰好整除边界**：对 `sidMulti`（5 条事件）请求
   `limit=5&order=desc`，确认不会因为 `LIMIT (limit + 1)` 误判多出一页。
6. **非法参数与冲突游标组合**：依次请求以下非法参数：
   - `order=newest`（非法排序值）
   - `limit=0`、`limit=-1`、`limit=201`、`limit=1.5`、`limit=abc`
   - `beforeSeq=0`、`beforeSeq=-2`、`beforeSeq=1.2`
   - `afterSeq=-1`、`afterSeq=foo`
   - `order=asc&beforeSeq=4`（游标与排序方向冲突）
   - `order=desc&afterSeq=1`（游标与排序方向冲突）
   - `beforeSeq=4&afterSeq=1`（双游标同时传入）

## 预期结果

1. 步骤 1 返回
   `200 OK`：`{ sessionId: sidEmpty, note: null, noteUpdatedAt: null, noteVersion: 0, totalEvents: 0, order: "desc", events: [], nextCursorSeq: null }`。
2. 步骤 2 返回 `200 OK`：`order: "desc"`、`totalEvents: 5`、`events` 按 `seq` 为
   `[5, 4, 3, 2, 1]`、`nextCursorSeq: null`，不含 `sidOther` 事件。
3. 步骤 3 倒序分页：
   - 第 1 页 `events` 序号 `[5, 4]`、`nextCursorSeq: 4`、`totalEvents: 5`；
   - 第 2 页 `events` 序号 `[3, 2]`、`nextCursorSeq: 2`；
   - 第 3 页 `events` 序号 `[1]`、`nextCursorSeq: null`；
   - `beforeSeq=1` 返回 `events: []`、`nextCursorSeq: null`。
4. 步骤 4 正序分页：
   - 第 1 页 `events` 序号 `[1, 2]`、`nextCursorSeq: 2`；
   - 第 2 页 `events` 序号 `[3, 4]`、`nextCursorSeq: 4`；
   - 第 3 页 `events` 序号 `[5]`、`nextCursorSeq: null`。
5. 步骤 5 返回全部 5 条事件且 `nextCursorSeq: null`（无空下一页）。
6. 步骤 6 所有非法与冲突参数请求一律返回 HTTP `400 Bad Request` 且
   `code === "VALIDATION_ERROR"`。
