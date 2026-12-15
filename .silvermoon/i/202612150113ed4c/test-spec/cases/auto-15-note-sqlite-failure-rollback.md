# auto-15：SQLite 持久化失败全回滚与诚实非 2xx 错误

- **用例 ID**：`auto-15-note-sqlite-failure-rollback`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-6`、`AC-7` / `Q4`、`Q6`
- **目标测试套件**：`apps/cli/test/state-storage.test.ts`、`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/cli-redesign.test.ts`

## 前置条件

- 已在 `apps/cli/src/state.ts` 复用 `State` 构造函数的
  `wrapDb?: (db: DatabaseSync) => DatabaseSync` 注入钩子。
- 已创建包含有效会话 `S_fail` 的 `State`（v3）与
  `DaemonService`，且已成功写入初始便签
  `"v1-初始内容"`（`noteVersion = 1`，`noteUpdatedAt = T1`，事件表恰有
  `seq = 1`）。

## 操作步骤

1. **注入“当前表已写、事件表失败”的半途故障（`SQLITE_IOERR` /
   `SQLITE_FULL`）**：
   - 通过 `wrapDb` 包装 `DatabaseSync.prepare`，在 SQL 命中
     `INSERT INTO session_note_events` 时抛出模拟
     `SQLITE_IOERR`（以及另跑一组模拟 `SQLITE_FULL` / `SQLITE_READONLY`）。
   - 调用 `state.setSessionNote(S_fail, "v2-应回滚", 1)`。
   - 捕获异常后，立即在同一连接以及重新打开的新 `State` 实例上查询
     `session_notes` 与 `session_note_events`。
2. **验证 Daemon HTTP 诚实错误与 `SQLITE_BUSY` 映射**：
   - 保持上述 `SQLITE_IOERR` 注入，发起
     `PUT /v1/sessions/${S_fail}/note`，请求体
     `{ "note": "v2-http-fail", "expectedNoteVersion": 1 }`。
   - 切换故障注入为 `SQLITE_BUSY`，再次发起相同
     `PUT /v1/sessions/${S_fail}/note`。
   - 调用 `GET /v1/sessions/${S_fail}` 与 `GET /v1/sessions/${S_fail}/note`
     验证读投影。
3. **验证 Daemon MCP 与 CLI 失败语义**：
   - 在故障注入生效期间，经 Daemon MCP 调用
     `session_note_set({ sessionId: S_fail, note: "v2-mcp-fail", expectedNoteVersion: 1 })`。
   - 执行 CLI 命令
     `ipab session note ${S_fail} "v2-cli-fail" --expect-version 1`。
4. **解除故障后验证恢复可写**：
   - 移除 `wrapDb` 故障触发开关，再次执行
     `PUT /v1/sessions/${S_fail}/note`（`expectedNoteVersion: 1`，`note: "v2-恢复后成功"`）。

## 预期结果

- 步骤 1 中，`State.transaction()` 完整执行 `ROLLBACK` 并向上抛出
  `HostError`（`code: "NOTE_PERSIST_FAILED"`, `phase: "session"`,
  `exitCode: 1`）；同连接与重开连接的 `session_notes` 仍严格保持
  `{ note: "v1-初始内容", updated_at: T1, version: 1 }`，`session_note_events`
  仅含 `seq = 1`，无半提交分叉。
- 步骤 2 中：
  - `SQLITE_IOERR` / `SQLITE_FULL` / `SQLITE_READONLY` 返回 HTTP
    `500 Internal Server Error`，错误载荷含 `code: "NOTE_PERSIST_FAILED"`；
  - `SQLITE_BUSY` 返回 HTTP `503 Service Unavailable`，错误载荷含
    `code: "NOTE_PERSIST_FAILED"`；
  - 绝不返回 `2xx`；`GET /v1/sessions/${S_fail}` 与
    `GET /v1/sessions/${S_fail}/note`
    返回内存/磁盘完全一致的 v1 便签（零内存分叉）。
- 步骤 3 中：
  - MCP 返回 `{ isError: true }` 且
    `structuredContent.code === "NOTE_PERSIST_FAILED"`；
  - CLI 以非零退出码（`1`）退出并在 `stderr`
    输出持久化失败错误，绝不输出成功提示。
- 步骤 4 中，故障解除后携带原 `expectedNoteVersion: 1` 写入成功，平滑演进至
  `noteVersion: 2` 且 `seq = 2` 的 `previousNote` 仍为 `"v1-初始内容"`。
