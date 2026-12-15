# auto-18：Daemon MCP 便签读写、历史与列表/详情工具

- **用例 ID**：`auto-18-daemon-mcp-note-tools`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-3`、`AC-5`、`AC-6`、`AC-7` / `Q3`、`Q7`
- **目标测试套件**：`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-mcp-branches.test.ts`、`apps/cli/test/daemon-mcp-security.test.ts`

## 前置条件

- 已启动测试 `DaemonMcpServer` 并连接标准 MCP 客户端，后端委托真实测试
  `DaemonService` 与 `State`（v3）。
- 已存在活跃会话 `S_live`（带旧别名 `s2`）与仅存于 `State.runs` 的已结束历史记录
  `R_hist`。

## 操作步骤

1. **静态工具清单与元数据校验**：
   - 调用 MCP `tools/list`，检查
     `session_note_set`、`session_note_history`、`session_list`、`session_inspect`
     的 `inputSchema`、`annotations` 与描述文本。
2. **正常设置、修改、同值幂等、清空与历史分页**：
   - 调用
     `session_note_set({ sessionId: S_live, note: "Agent 接手排查", expectedNoteVersion: 0 })`。
   - 使用旧别名调用
     `session_note_set({ sessionId: "s2", note: "  Agent 接手排查\r\n", expectedNoteVersion: 1 })`
     验证规范化与同值幂等。
   - 调用
     `session_note_set({ sessionId: R_hist, note: "历史归档补记", expectedNoteVersion: 0 })`
     与随后清空
     `session_note_set({ sessionId: R_hist, note: null, expectedNoteVersion: 1 })`。
   - 调用
     `session_note_history({ sessionId: R_hist, limit: 1, order: "desc" })`，再按返回的
     `nextCursorSeq` 请求下一页；同时测试 `order: "asc"` + `afterSeq: 0`。
3. **列表与详情工具一致性**：
   - 调用 `session_list({ includeArchived: true })` 与
     `session_inspect({ sessionId: S_live })`、`session_inspect({ sessionId: R_hist })`，与对应 Daemon
     HTTP 响应逐字段对比。
4. **错误路径与结构化错误载荷**：
   - 触发冲突：`session_note_set({ sessionId: R_hist, note: "过期提交", expectedNoteVersion: 0 })`；
   - 触发不存在：`session_note_set({ sessionId: "00000000-0000-4000-8000-000000000001", note: "x", expectedNoteVersion: 0 })`；
   - 触发超长：`session_note_set({ sessionId: S_live, note: "a".repeat(4097), expectedNoteVersion: 1 })`；
   - 触发非法历史参数：`session_note_history({ sessionId: R_hist, order: "asc", beforeSeq: 2 })`。

## 预期结果

- 步骤 1 中：
  - `session_note_set` 标注
    `{ readOnlyHint: false, destructiveHint: false, idempotentHint: true }`，`sessionId`、`note`（`string | null`）、`expectedNoteVersion`（`integer >= 0`）均为必填；
  - `session_note_history` 标注 `{ readOnlyHint: true }`；
  - `session_list` / `session_inspect` 描述示例已更新为规范 UUID（不再以 `s1`
    作为主示例）并说明兼容旧 ID。
- 步骤 2 中：
  - 首次写入返回 `changed: true, noteVersion: 1`；旧别名 `s2`
    同值写入返回规范 UUID
    `sessionId: S_live`、`changed: false, event: null, noteVersion: 1`；
  - 历史记录 `R_hist` 支持设置与清空，`session_note_history` 正/倒序分页与
    `nextCursorSeq` 均与 HTTP 接口结果完全一致。
- 步骤 3 中，`session_list` 与 `session_inspect` 的 `structuredContent` 均包含
  `note`、`noteUpdatedAt`、`noteVersion`，数值与 HTTP 接口 100% 一致。
- 步骤 4 中，所有错误调用均返回 `isError: true`，且 `structuredContent`
  保留结构化 `code`（依次为
  `NOTE_VERSION_CONFLICT`、`SESSION_NOT_FOUND`、`NOTE_TOO_LONG`、`VALIDATION_ERROR`）与
  `details`；冲突时 `details` 含
  `currentNote`、`currentNoteUpdatedAt`、`currentNoteVersion: 2`。
