# `auto-08-note-atomic-write-events-and-idempotency`：当前值与事件原子提交、重启恢复及同值幂等

- **用例 ID**：`auto-08-note-atomic-write-events-and-idempotency`
- **分类**：实现测试（自动化）— SQLite 持久化模型、输入规范化与历史查询
- **映射验收 / 设计**：`AC-6`、`AC-7` / `Q3`、`Q4`、`Q8`
- **目标测试套件**：`apps/cli/test/state-storage.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中打开 Schema v3
   `State`（`state.sqlite`），选定规范 UUID `sid`。

## 操作步骤

1. **初始读取**：调用 `state.getSessionNote(sid)` 与
   `state.listSessionNoteEvents(sid)`。
2. **首次对无便签记录执行清空（幂等）**：调用
   `state.setSessionNote(sid, null, 0)`，随后再传纯空白规范化结果
   `null`（`expectedNoteVersion: 0`）。
3. **首次设置**：调用 `state.setSessionNote(sid, "排查构建失败", 0)`，记录返回的
   `noteUpdatedAt`（`T1`）、`noteVersion` 与 `event`。
4. **同值重复写入（含规范化等价文本）**：
   - 先对 `"  排查构建失败\r\n"` 执行 `normalizeSessionNote` 得到
     `"排查构建失败"`，调用 `state.setSessionNote(sid, "排查构建失败", 1)`。
5. **修改内容**：调用
   `state.setSessionNote(sid, "已定位：缺少 lockfile", 1)`，记录 `T2` 与
   `event`。
6. **显式清空**：调用 `state.setSessionNote(sid, null, 2)`，记录 `T3` 与
   `event`。
7. **清空后再次清空（幂等）**：调用 `state.setSessionNote(sid, null, 3)`。
8. **清空后重新设置**：调用
   `state.setSessionNote(sid, "交接给发布值班", 3)`，记录 `T4` 与 `event`。
9. **模拟重启恢复**：关闭 `State` 实例，重新打开同一 `state.sqlite`，执行
   `getSessionNote(sid)`、批量读取 `getSessionNotes([sid])` 与
   `listSessionNoteEvents(sid, { order: "asc" })`，并直查 SQLite `session_notes`
   与 `session_note_events` 表。

## 预期结果

1. 步骤 1 返回
   `{ note: null, noteUpdatedAt: null, noteVersion: 0 }`，事件表行数为 `0`。
2. 步骤 2 触发同值幂等短路：返回
   `{ changed: false, event: null, note: null, noteUpdatedAt: null, noteVersion: 0 }`，`session_notes`
   与 `session_note_events` 仍为 `0` 行。
3. 步骤 3 返回
   `{ changed: true, note: "排查构建失败", noteUpdatedAt: T1, noteVersion: 1, event: { seq: 1, createdAt: T1, previousNote: null, nextNote: "排查构建失败" } }`（`T1`
   为合法 RFC3339 UTC 字符串）。
4. 步骤 4 返回
   `{ changed: false, event: null, note: "排查构建失败", noteUpdatedAt: T1, noteVersion: 1 }`；`noteUpdatedAt`
   严格等于 `T1`，事件表仍只有 1 行。
5. 步骤 5 返回
   `changed: true`、`noteVersion: 2`、`event: { seq: 2, createdAt: T2, previousNote: "排查构建失败", nextNote: "已定位：缺少 lockfile" }`。
6. 步骤 6 返回
   `changed: true`、`note: null`、`noteUpdatedAt: T3`、`noteVersion: 3`、`event: { seq: 3, createdAt: T3, previousNote: "已定位：缺少 lockfile", nextNote: null }`（清空显式推进版本与更新时间）。
7. 步骤 7 返回
   `changed: false`、`event: null`、`note: null`、`noteUpdatedAt: T3`、`noteVersion: 3`，不新增事件。
8. 步骤 8 返回
   `changed: true`、`noteVersion: 4`、`event: { seq: 4, createdAt: T4, previousNote: null, nextNote: "交接给发布值班" }`。
9. 步骤 9 重启后当前值精确为
   `{ note: "交接给发布值班", noteUpdatedAt: T4, noteVersion: 4 }`；事件表恰有 4 行，`seq`
   严格连续为 `1, 2, 3, 4`，每行 `previous_note`/`next_note`
   与每次提交前后值完全一致，且
   `session_notes.version === MAX(session_note_events.seq)`。
