# auto-19：Console `edit-session-note` 最小权限与 IPC 桥接

- **用例 ID**：`auto-19-console-ipc-permission-and-host-bridge`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-3`、`AC-4`、`AC-5`、`AC-8` / `Q2`、`Q7`
- **目标测试套件**：`apps/cli/test/system-console.test.ts`、`apps/cli/test/context.test.ts`、`bundles/system-console/test/server.test.ts`

## 前置条件

- `ConsolePermission` 已扩展为
  `"observe" | "close-session" | "embed-session" | "edit-session-note"`，`ALLOWED_QUERY_KINDS`
  已纳入 `"sessionNoteHistory"`。
- 测试环境中存在：
  1. 内置 `builtin://console` 授予的完整 `ConsoleGrant`（含
     `"edit-session-note"`）；
  2. 降权 `ConsoleGrant`（仅含
     `["observe", "close-session", "embed-session"]`，不含
     `"edit-session-note"`）与仅含 `["edit-session-note"]`（不含 `"observe"`）的
     `ConsoleGrant`；
  3. 第三方非内置 App 的普通 `Context`（无 Console 授权）。
- 已存在目标会话 `S_dirty`（含未保存修改 / 脏草稿状态，便于验证关闭保护解耦）。

## 操作步骤

1. **最小权限边界校验（`SystemConsoleService`）**：
   - 使用第三方 App 身份或降权 `ConsoleGrant`（无 `"edit-session-note"`）调用
     `SystemConsoleService.setSessionNote(grant, { sessionId: S_dirty, note: "越权写入", expectedNoteVersion: 0 })`。
   - 使用不含 `"observe"` 的 `ConsoleGrant` 调用
     `SystemConsoleService.query(grant, { kind: "sessionNoteHistory", sessionId: S_dirty })`。
   - 验证 `builtin://console` 启动授权包含
     `"edit-session-note"`，而普通第三方 App 授权不包含任何 Console 写权限。
2. **宿主 IPC 与 Console MCP App 服务端桥接**：
   - 通过 `context.systemConsole.setSessionNote` ↔ IPC `consoleSetSessionNote` ↔
     `DaemonService.setSessionNote()` 对 `S_dirty` 写入便签
     `"已记录脏态原因，请勿直接关闭"`（`expectedNoteVersion: 0`）。
   - 经 `bundles/system-console/src/server/app.ts` 注册的
     `console_session_note_set` 与 `console_session_note_history`
     工具执行一次更新、一次过期版本冲突（`expectedNoteVersion: 0`）与一次历史查询。
3. **关闭预览与提交路径零耦合验证**：
   - 在 `S_dirty` 写入 `"可以安全关闭"` 便签前、后，分别调用
     `SystemConsoleService.closePreview(grant, { targetId: S_dirty })` 并比对
     `controlVersion`、`allowedActions`、`outputGuard`；再调用
     `closeCommit`（配合预期动作）检查执行前后 `session_notes` 与
     `session_note_events` 变化。

## 预期结果

- 步骤 1 中，缺少 `"edit-session-note"` 的写调用与缺少 `"observe"`
  的历史查询均被宿主权限校验拒绝（抛出权限错误），`state.sqlite`
  不发生任何写入；第三方 App 无法获取 `"edit-session-note"` 权限。
- 步骤 2 中：
  - IPC `consoleSetSessionNote` 正常落盘并返回
    `{ sessionId: S_dirty, note, noteUpdatedAt, noteVersion: 1, changed: true, event }`；
  - `console_session_note_history` 返回对应事件列表；
  - `console_session_note_set` 在版本冲突时返回 `isError: true`，且
    `structuredContent` 完整透传 `code: "NOTE_VERSION_CONFLICT"` 与
    `details`（`currentNote`、`currentNoteUpdatedAt`、`currentNoteVersion`）。
- 步骤 3 中，修改便签前后 `computeControlVersion` 产物、`allowedCloseActions` 与
  `assessOutputGuard` 结果**完全一致**；`closePreview` 与 `closeCommit`
  既不读取便签作为放行依据，也不修改或删除便签数据。
