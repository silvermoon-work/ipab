# `auto-13-note-concurrency-cas-conflict`：并发编辑乐观锁 `409 NOTE_VERSION_CONFLICT` 与快照回传

- **用例 ID**：`auto-13-note-concurrency-cas-conflict`
- **分类**：实现测试（自动化）— 全生命周期编辑、解耦不变量与并发/故障协调
- **映射验收 / 设计**：`AC-7` / `Q6`、`Q8`
- **目标测试套件**：`apps/cli/test/state-storage.test.ts`、`apps/cli/test/daemon-api.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中初始化 `DaemonService` 与 `State`，创建规范会话
   `sid`。
2. 预先将 `sid` 的便签设置为
   `"初始说明"`（`noteVersion = 1`，`noteUpdatedAt = T1`）。

## 操作步骤

1. **并行并发写入竞争（同一 `expectedNoteVersion = 1`）**：通过 `Promise.all`
   同时发出两个 `PUT /v1/sessions/${sid}/note` 请求：
   - 请求 A：`{ note: "Agent-A 的结论", expectedNoteVersion: 1 }`
   - 请求 B：`{ note: "用户-B 的补充", expectedNoteVersion: 1 }`
2. **过期版本且目标文本恰好与最新值相同**：记录步骤 1 胜出者的最新便签
   `winnerNote`（`noteVersion = 2`，`noteUpdatedAt = T2`），再发送携带过期版本
   `expectedNoteVersion: 1` 且 `note: winnerNote` 的
   `PUT /v1/sessions/${sid}/note`。
3. **基于冲突回传快照重试**：使用步骤 1 失败方收到的
   `details.currentNoteVersion`（`2`）重新提交
   `{ note: "合并后结论", expectedNoteVersion: 2 }`（推进至
   `noteVersion = 3`）。
4. **过期版本执行清空与清空后过期写入**：
   - 发送 `{ note: null, expectedNoteVersion: 1 }`（过期清空）；
   - 携带 `expectedNoteVersion: 3` 正常清空至 `noteVersion = 4`，再发送
     `{ note: "基于清空前版本", expectedNoteVersion: 3 }`。
5. **非法版本参数校验**：发送缺少
   `expectedNoteVersion`、`expectedNoteVersion: -1`、`expectedNoteVersion: 1.5`
   或 `expectedNoteVersion: "1"` 的请求。

## 预期结果

1. 步骤 1 中恰有
   **1 个请求成功**（`200 OK`，`noteVersion: 2`，`changed: true`），另
   **1 个请求失败**（HTTP `409 Conflict`）：
   - 错误码 `code === "NOTE_VERSION_CONFLICT"`；
   - `details` 严格包含：
     - `sessionId === sid`
     - `expectedNoteVersion === 1`
     - `currentNoteVersion === 2`
     - `currentNote === winnerNote`
     - `currentNoteUpdatedAt === T2`
   - 胜出者的写入未被后到请求静默覆盖，事件表恰新增 1 条 `seq = 2` 记录。
2. 步骤 2 尽管
   `note === winnerNote`（与最新值相同），因先于同值短路校验乐观锁版本，仍返回
   `409 NOTE_VERSION_CONFLICT` 及完整最新 `details` 快照，不误报
   `200 changed: false`。
3. 步骤 3 携带最新版本号重试成功（`200 OK`，`noteVersion: 3`，事件 `seq = 3` 的
   `previousNote === winnerNote`、`nextNote === "合并后结论"`）。
4. 步骤 4 两次过期版本请求均返回 `409 NOTE_VERSION_CONFLICT`（清空后重试的
   `details.currentNote === null`、`currentNoteVersion === 4`），证实清空保留单调版本号可拦住过期写入。
5. 步骤 5 全部非法 `expectedNoteVersion` 请求均返回 `400 VALIDATION_ERROR`。
