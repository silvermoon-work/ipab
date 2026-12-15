# 实现记录（Ledger）：统一 Session / Run 身份与可编辑便签

> **Idea ID**：`202612150113ed4c`（`session-run-id-and-notes`）
>
> **关联测试规格**：[test-spec/Spec.md](../test-spec/Spec.md)（已接受版本
> `9065f77a4c594ce17dacf05a23c9e5e601bd6748`）

## 实现内容（做了哪些东西）

1. **核心层、SQLite v3 存储与 Daemon / CLI / MCP / Console Host
   IPC（`4aa71d4ddbf51b909306fec565c62aafba8abbc4`）**
   - **统一 Run / Session
     UUID 身份与 v3 迁移**（`apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/daemon-browser-host.ts`、`apps/cli/src/daemon-api.ts`）：
     - 移除 `nextSessionNumber` 与
       `allocateSessionId()`；`launchDaemonSession`、`registerCliChannelSession`
       与携带 `runId` 的 `registerCliSession` 直接沿用规范 UUID
       `sessionId === runId`，未传 `runId` 的注册保留 `runId: null` 且绝不伪造
       `RunRecord`。
     - `sessions.json` 升级至 `v: 3`；`SessionRegistry.init()`
       对 v1/v2 执行确定性迁移（带 `runId` 保留原 `runId` 并合并重复 `runId`
       别名；缺 `runId` 按 SHA-256 派生 RFC 4122 UUID 且
       `runId: null`；损坏数据或回写失败显式抛 `INVALID_SESSION_STATE`）。
     - 新增 `resolveSessionId()`
       覆盖所有 Registry、HTTP、CLI、MCP、Embed、Console 与浏览器宿主入口；`GET /ui/sessions/:legacyId?token=...`
       验 token 后 `302 Found` 重定向至规范 UUID；`removeSession()`
       同步清理旧别名。
   - **便签规范化与 SQLite
     v3 原子存储**（`apps/cli/src/session-note.ts`、`apps/cli/src/state.ts`、`apps/cli/src/history.ts`）：
     - 新增 `normalizeSessionNote`（拒绝非法控制字符、允许
       `\t`/`\n`/`\r`、换行统一 `\n`、`.trim()` 后空串归 `null`、上限 `4096`
       Unicode 码点且 `<= 16384` UTF-8 字节）。
     - `STATE_SCHEMA_VERSION` 升至 `3`，幂等建表 `session_notes` 与
       `session_note_events (PRIMARY KEY (session_id, seq))`（不绑定 `runs`
       外键）。
     - `State.setSessionNote` 在单次 `BEGIN IMMEDIATE` 事务内原子校验
       `expectedNoteVersion`（冲突抛 `NOTE_VERSION_CONFLICT`
       含最新快照）、执行同值幂等短路、更新当前值并追加事件；SQLite 写错回滚后包装为
       `NOTE_PERSIST_FAILED`。
     - `State.listSessionNoteEvents` 支持
       `order`/`limit(1..200)`/`beforeSeq`/`afterSeq` 直接分页；`removeHistory`
       在无残留 `SessionRegistry` 条目时同事务清理便签与事件。
   - **全生命周期编辑、解耦与并发/删除竞态保护**（`apps/cli/src/daemon-api.ts`、`apps/cli/src/system-console.ts`）：
     - 存在性校验覆盖 `SessionRegistry ∪ activeRuns ∪ State.runs`
       全部 8 种状态与纯历史 Run；写便签不触碰运行状态、`lastActivityAt`、闲置计时器、`detached`
       激活、`endedAt`、`outputCid`、`reuseKey` 及关闭协商/输出守卫。
     - 使用每 ID `KeyedMutex` + 引用计数 `deletingSessionCounts` 墓碑协调
       `setSessionNote`
       与并发显式删除，避免异步 Store 释放期 TOCTOU 竞态与孤立事件。
   - **HTTP / Client / CLI / MCP / Console
     IPC 契约**（`apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-client.ts`、`apps/cli/src/cli-spec.ts`、`apps/cli/src/cli.ts`、`apps/cli/src/daemon-mcp.ts`、`apps/cli/src/system-console.ts`、`apps/cli/src/ipc.ts`、`apps/cli/src/context.ts`）：
     - 全读接口投影 `{ note, noteUpdatedAt, noteVersion }`；新增
       `GET/PUT /v1/sessions/:id/note`、`GET /v1/sessions/:id/note/history`、`DaemonClient.sessions.noteGet/noteSet/noteHistory`、`ipab session note`
       子命令与 `session list` `NOTE` 列 / `session show`
       独立便签区、MCP 静态工具 `session_note_set` /
       `session_note_history`、`ConsolePermission` `"edit-session-note"`（仅授
       `builtin://console`）与 `consoleSetSessionNote` / `sessionNoteHistory`
       IPC。
   - **独立 Code Review 修复**（同合入 `4aa71d4d`）：
     - 修复 `buildCombinedRuns` 中 `attentionGroup` 按统一 `entry.key`
       去重避免重复计数与重复 React key；
     - 修复 `registerCliChannelSession` 重连在 `maxSessions`
       满载时被误拒、重连清理旧 `reason` 与 `runId` trim 一致性；
     - 将 `deletingSessionIds` 从 `Set` 升级为引用计数 `Map<string, number>`
       消除并发删除墓碑提前清除竞态。

2. **System Console 前后端实现（`436cfb064403fcffe5fba8324f6abc1cb03ca108`）**
   - 服务端（`bundles/system-console/src/server/host.ts`、`app.ts`）：接入
     `setSessionNote` 与 `sessionNoteHistory`，注册 `console_session_note_set`
     与 `console_session_note_history`，透传结构化 `code` 与 `details`。
   - 共享模型与前端（`bundles/system-console/src/shared/model.ts`、`sessions-model.ts`、`ConsoleApp.tsx`、`SessionsView.tsx`、`SessionInspector.tsx`、`web/mcp-view.tsx`、`web/style.css`）：
     - 列表仅在有便签时渲染单行截断 `便签：...`
       摘要（附更新时间 tooltip），无便签零噪音；支持本地搜索匹配便签。
     - 详情渲染独立 `便签` 区块（标注 `人工 / Agent 注释 · 非系统运行状态`，与
       `运行状态`/`运行结束时间`/`保存与成果`
       清晰隔离），全生命周期可编辑，提供简洁一致按钮（`编辑`、`保存`、`清空`、`取消`、`变更历史`、`加载最新`、`覆盖保存`、`加载更多`），冲突及持久失败时保留草稿并即时同步列表与详情快照。

3. **直接相关文档更新（`b102e577d9cd9eb980b30a3658e8f95a6acdf68f`）**
   - 更新 `README.md`、`docs/reference.md`、`docs/open-app.md` 与
     `skills/ipab/references/USAGE.md`，同步统一 Run/Session UUID 身份、旧 `sN`
     兼容与 302 重定向、`ipab session note`、HTTP `/v1/sessions/:id/note*`
     及 MCP `session_note_set`/`session_note_history`。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/session-notes.test.ts`（21 项单元测试与集成测试，覆盖
    `auto-01`–`auto-19` 核心链路及 code-review 修复的 `attention`
    去重、满载重连、并发双删墓碑回归）
  - `bundles/system-console/test/server.test.ts`（新增
    `console_session_note_set` / `console_session_note_history`
    桥接、参数校验与结构化错误透传测试）
  - `bundles/system-console/test/console.test.tsx` 与
    `bundles/system-console/test/mcp-view.test.tsx`（新增 `auto-20`
    列表摘要与零噪音空态、本地便签搜索、已结束会话编辑与事实分层、冲突草稿保留及
    `加载最新`/`覆盖保存`、持久化失败草稿保留、历史展开与 `加载更多` 分页、MCP
    client 结构化错误解析测试）
- **修改**（适配统一 UUID 身份、v3 `sessions.json`、41 个 MCP 静态工具、Console
  `run:` 规范键及新 `RunEntry`/`ConsoleClientPort` 字段）：
  - `apps/cli/test/daemon-api.test.ts`、`apps/cli/test/daemon-api-branches.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-session-lifecycle.test.ts`、`apps/cli/test/daemon-session-registry-branches.test.ts`、`apps/cli/test/local-swarm.test.ts`、`apps/cli/test/open-drafts-and-lifecycle.test.ts`、`apps/cli/test/system-console.test.ts`
  - `bundles/system-console/test/card-preview.test.tsx`、`bundles/system-console/test/embedded-session.test.tsx`
- **删除**：无。
- **提交 commit**：`4aa71d4ddbf51b909306fec565c62aafba8abbc4`、`436cfb064403fcffe5fba8324f6abc1cb03ca108`、`b102e577d9cd9eb980b30a3658e8f95a6acdf68f`。

## 验证记录（验了哪些东西）

- **全仓质量门禁 `pnpm check`**（包含上述全部实现与文档变更；覆盖
  `format-check`、`build`、`lint-package`、`typecheck`、`lint-workspace`、`test-ci`）：
  - 结果：**全部通过**（`Tasks: 38 successful, 38 total`，退出码 `0`）
  - `@ipab/cli` `test-ci`：**81 passed | 12 skipped (93 files)**，**832 passed |
    411 skipped (1243 tests)**
  - `@ipab/system-console` `test-ci` / `test`：**5/5 files, 84/84 tests passed**
  - 内置 `system-console` Bundle
    CAR 校验通过：`bafybeiaqjaskdik4zx646pownwsirbhoz3t5i3leluo7s5xmcppbcvdiya`
- **System Console 覆盖率门禁
  `pnpm --filter @ipab/system-console run test-coverage`**：
  - 结果：**通过**（84/84 passed；Statements `94.55%`、Branches
    `91.16%`、Functions `98.13%`、Lines `96.91%`，四项均 `>= 90%`）
- **定向关键套件回归验证**（`session-notes.test.ts`、`system-console.test.ts`、`daemon-session-registry-branches.test.ts`、`daemon-api.test.ts`、`open-session-reuse-and-sync.test.ts`）：
  - 结果：**5/5 files, 149/149 tests passed**
- **静态检查**：`prettier --check`、`tsc --noEmit`、`publint --strict`、`eslint --max-warnings=0`
  全部 `0 errors, 0 warnings`。
