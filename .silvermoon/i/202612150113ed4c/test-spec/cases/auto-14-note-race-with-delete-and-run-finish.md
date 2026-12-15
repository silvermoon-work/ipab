# auto-14：写便签与显式删除及运行结束的并发竞态协调

- **用例 ID**：`auto-14-note-race-with-delete-and-run-finish`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-3`、`AC-4`、`AC-7` / `Q2`、`Q6`
- **目标测试套件**：`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/daemon-session-lifecycle.test.ts`

## 前置条件

- 已在 `DaemonService` 中引入每规范 ID 串行互斥锁
  `sessionNoteDeleteMutex`（`KeyedMutex`）与墓碑集合 `deletingSessionIds`。
- 测试环境已启动隔离的 `DaemonService`、`SessionRegistry` 与
  `State`（`state.sqlite` v3）。
- 已准备两类会话夹具：
  1. 终态可删会话 `S_del`（含 `SessionRegistry` 记录、`State.runs`
     记录与初始便签 `version = 1`，并在 `removeHistory` 的异步 Store 释放钩子
     `store.recoverOwner` / `store.reconcile` 中可注入可控 Deferred 屏障）；
  2. 不可删活跃会话 `S_alive`（进程存活，删除会触发 `SESSION_ACTIVE` /
     `SESSION_PROCESS_ALIVE`）；
  3. 正在运行中的托管会话 `S_run`（`activeRuns` 与 `SessionRegistry`
     均已注册，初始便签 `version = 0`）。

## 操作步骤

1. **写便签与显式删除并发（删除先进入异步释放阶段）**：
   - 在 `removeHistory` 的异步释放步骤注入屏障，启动
     `handleSessionsRemove([S_del])`（或 `POST /v1/sessions/rm`），等待其进入
     `deletingSessionIds` 并暂停于异步释放前。
   - 并发调用 `DaemonService.setSessionNote(S_del, "竞态写入", 1)`（及
     `PUT /v1/sessions/${S_del}/note`）。
   - 释放删除屏障并等待删除流程完成，查询 `state.sqlite` 的
     `runs`、`session_notes` 与 `session_note_events`。
2. **写便签与显式删除并发（高频交错）**：
   - 对 5 组独立终态会话，使用
     `Promise.allSettled([setSessionNote(id, "并发内容", 0), handleSessionsRemove([id])])`
     并发执行。
   - 检查每组会话的返回结果与数据库终态。
3. **删除失败中止时的墓碑回滚**：
   - 对活跃会话 `S_alive` 发起 `handleSessionsRemove([S_alive])` 使其因
     `SESSION_ACTIVE` / `SESSION_PROCESS_ALIVE` 失败中止。
   - 随后立即调用 `setSessionNote(S_alive, "删除失败后仍可编辑", 0)`。
4. **写便签与运行结束并发（无可见性空窗）**：
   - 对运行中会话 `S_run`，同时调用
     `handleRunFinish(S_run, { status: "finished", outputCid, ... })`（及另建一条会话覆盖
     `handleRunCancel`）与 `setSessionNote(S_run, "运行结束瞬间补写结论", 0)`。
   - 等待两个操作全部完成，分别查询
     `State.getRun(S_run)`、`SessionRegistry.getSessionDetail(S_run)`、`State.getSessionNote(S_run)`
     与 `State.listSessionNoteEvents(S_run)`。

## 预期结果

- 步骤 1 中，在 `S_del` 处于 `deletingSessionIds` 期间发起的写便签立即失败，返回
  `404 SESSION_NOT_FOUND`；删除完成后 `SessionRegistry`、`runs`、`session_notes`
  与 `session_note_events` 均无 `S_del` 记录，绝不残留孤立事件或重建记录。
- 步骤 2 中，每组会话最终删除均成功，且无论写入在删除前还是删除后排到互斥锁，最终
  `session_notes` 与 `session_note_events` 均被彻底清空为 `0`
  行；写入若排在删除后则明确返回 `404 SESSION_NOT_FOUND`。
- 步骤 3 中，删除失败后 `deletingSessionIds` 在 `finally` 中被清理，`S_alive`
  原记录与便签未被误删，且后续 `setSessionNote` 成功返回 `noteVersion: 1`。
- 步骤 4 中，`handleRunFinish` / `handleRunCancel` 在完成 `saveHistory()`
  后才移除 `activeRuns`，写便签不会遭遇短暂 `404` 空窗且双双成功；`runs`
  表中的真实 `status`、`endedAt`、`outputCid` 完整无篡改，同时 `session_notes`
  保存 `"运行结束瞬间补写结论"`、`noteVersion === 1` 且 `session_note_events`
  恰有 1 条 `seq = 1` 的事件。
