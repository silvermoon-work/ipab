# `auto-12-note-reject-missing-and-deleted-records`：拒绝不存在或已删记录并随显式删除原子清理

- **用例 ID**：`auto-12-note-reject-missing-and-deleted-records`
- **分类**：实现测试（自动化）— 全生命周期编辑、解耦不变量与并发/故障协调
- **映射验收 / 设计**：`AC-3`、`AC-6`、`AC-7` / `Q2`、`Q6`、`Q8`
- **目标测试套件**：`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/history.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中初始化 `DaemonService`、`SessionRegistry` 与
   `State`。
2. 准备 4 类目标夹具：
   - `missingUuid`：不存在于 `SessionRegistry`、`activeRuns` 或 `State.runs`
     的合法 UUID；
   - `sidBoth`：同时存在于 `SessionRegistry`（终态 `finished`）与
     `State.runs`，且已写入 2 条便签事件（`noteVersion = 2`）；
   - `sidRegistryOnly`：仅存在于 `SessionRegistry`（`runId: null`，终态
     `finished`），已写入 1 条便签事件；
   - `sidHistoryOnly`：仅存在于 `State.runs`（已移出
     `SessionRegistry`），已写入 2 条便签事件。

## 操作步骤

1. **不存在目标拒绝**：对 `missingUuid` 依次调用
   `GET /v1/sessions/${missingUuid}/note`、`PUT /v1/sessions/${missingUuid}/note`（`{ note: "幽灵便签", expectedNoteVersion: 0 }`）与
   `GET /v1/sessions/${missingUuid}/note/history`。
2. **无权限调用拒绝**：对存在会话 `sidBoth` 发送无 `Bearer`
   token 或错误 token 的 `PUT /v1/sessions/${sidBoth}/note`。
3. **仅删历史而终态 Session 仍在注册表**：对 `sidBoth` 仅执行
   `history rm`（`POST /v1/runs/remove` / `removeHistory`），检查
   `session_notes` 与 `session_note_events` 是否仍保留且仍可读写。
4. **显式删除 `SessionRegistry` 记录**：
   - 对 `sidBoth` 执行 `session rm`（`POST /v1/sessions/rm`）；
   - 对 `sidRegistryOnly` 执行 `session rm`；
   - 对 `sidHistoryOnly` 执行 `history rm`（此时 `SessionRegistry` 中无该 ID）。
5. **删除后 SQLite 清理验证与再写拦截**：
   - 直查 SQLite `session_notes` 与 `session_note_events`；
   - 对已删的 `sidBoth`、`sidRegistryOnly`、`sidHistoryOnly` 再次执行
     `GET/PUT .../note` 与 `GET .../note/history`；
   - 核查 `SessionRegistry`、`sessions.json`、`State.runs`、`session_notes` 与
     `session_note_events` 确认未重建任何记录。

## 预期结果

1. 步骤 1 对 `missingUuid` 的全部读写与历史查询均返回
   `404`（`code: "SESSION_NOT_FOUND"`）；`SessionRegistry`、`runs`、`session_notes`、`session_note_events`
   均无 `missingUuid` 记录。
2. 步骤 2 无权限请求被鉴权中间件拦截返回 `401`/`403`，`sidBoth` 的
   `note`、`noteVersion` 与事件数均保持不变。
3. 步骤 3 中 `sidBoth` 的 `runs` 行被删除，但因 `SessionRegistry`
   仍保留其终态记录，其 `session_notes` 与 `session_note_events`
   **不被误删**，仍可继续读写便签。
4. 步骤 4 执行完成后，`sidBoth`、`sidRegistryOnly`、`sidHistoryOnly` 对应的
   `session_notes` 行与 `session_note_events`
   行均在事务内被彻底清空（`COUNT(*) === 0`）。
5. 步骤 5 对 3 个已删 ID 的读写与历史查询均返回
   `404 SESSION_NOT_FOUND`；**绝不**重新创建 `SessionRegistry` 条目或 `runs`
   记录，也**不写入**任何孤立 `session_notes` 或 `session_note_events` 行。
