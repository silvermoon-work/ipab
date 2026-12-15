# `auto-06-sqlite-schema-v2-to-v3-migration`：`state.sqlite` Schema v2 → v3 无损迁移

- **用例 ID**：`auto-06-sqlite-schema-v2-to-v3-migration`
- **分类**：实现测试（自动化）— SQLite 持久化模型、输入规范化与历史查询
- **映射验收 / 设计**：`AC-6`、`AC-7` / `Q4`、`Q6`
- **目标测试套件**：`apps/cli/test/state-storage.test.ts`

## 前置条件

1. 在隔离临时目录中使用 `node:sqlite` `DatabaseSync` 手工创建一个真实 `v2`
   版本的 `state.sqlite`：
   - 设置 `PRAGMA journal_mode = WAL` 与 `PRAGMA user_version = 2`；
   - 按既有 v2 DDL 创建 `runs` 与 `holds` 表；
   - 插入至少 2 条 `runs` 记录（`runA`、`runB`）与 1 条 `holds` 记录。
2. 确认此时数据库中尚未存在 `session_notes` 与 `session_note_events` 表。

## 操作步骤

1. 通过 `openStateStorage(stateDir)` / `new State(dbPath)` 打开该 v2
   `state.sqlite`。
2. 使用 SQLite PRAGMA 与 `sqlite_master` 检查
   `user_version`、`journal_mode`、表结构及主键/约束定义。
3. 查询迁移后的 `runs` 与 `holds` 表，与迁移前预置数据逐字段比对。
4. 关闭 `State` 并重新打开同一
   `state.sqlite`，验证快速打开路径（`user_version === 3`）幂等通过且不触发重复迁移或数据丢失。
5. 在一个全新空目录中打开 `State`，验证新建数据库直接初始化为
   `STATE_SCHEMA_VERSION = 3` 且包含完整表结构。

## 预期结果

1. 迁移后 `PRAGMA user_version` 为 `3`，`PRAGMA journal_mode` 保持为 `"wal"`。
2. `session_notes` 表已创建，包含列
   `session_id TEXT PRIMARY KEY`、`note TEXT`、`updated_at TEXT NOT NULL`、`version INTEGER NOT NULL`（含
   `CHECK (version >= 1)`，**无**指向 `runs(id)` 的外键约束）。
3. `session_note_events` 表已创建，包含列
   `session_id TEXT NOT NULL`、`seq INTEGER NOT NULL`（`CHECK (seq >= 1)`）、`created_at TEXT NOT NULL`、`previous_note TEXT`、`next_note TEXT`，且复合主键严格为
   `PRIMARY KEY (session_id, seq)`，**不含** `prev_event_id` 列或指向 `runs(id)`
   的外键。
4. 既有 `runs`（`runA`、`runB`）与 `holds`
   数据 100% 完好无损，未新增任何独立 SQLite 文件或 JSONL 文件。
5. 重新打开与全新初始化均成功，幂等无报错。
