# `auto-10-note-full-lifecycle-editing`：全状态与历史记录可编辑便签

- **用例 ID**：`auto-10-note-full-lifecycle-editing`
- **分类**：实现测试（自动化）— 全生命周期编辑、解耦不变量与并发/故障协调
- **映射验收 / 设计**：`AC-3`、`AC-5` / `Q2`、`Q3`
- **目标测试套件**：`apps/cli/test/daemon-session-lifecycle.test.ts`、`apps/cli/test/daemon-api.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中启动 `DaemonService`（含
   `SessionRegistry`、`activeRuns` 与 `State`）。
2. 准备覆盖全部保留形态与状态的 11 组测试记录（均持有各自规范 UUID）：
   - `SessionRegistry` 中的全部 8 种
     `SessionStatus`：`starting`、`active`、`detached`、`closing`、`disconnected`、`finished`、`interrupted`、`crashed`；
   - 仅存在于 `DaemonService.activeRuns`（尚未建立或无托管 Session）的活跃 Run；
   - 仅存在于 `State.runs` 的正常已归档历史 `RunRecord`（已移出
     `SessionRegistry`）；
   - 仅存在于 `State.runs` 的预检失败历史
     `RunRecord`（`status: "failed"`，从未进入 `SessionRegistry`）。

## 操作步骤

1. 对上述 11 条记录逐一执行完整三步写链路（经 `DaemonService.setSessionNote` /
   `PUT /v1/sessions/:id/note`）：
   - 设置便签：`{ note: "状态-<label>-初次记录", expectedNoteVersion: 0 }`；
   - 修改便签：`{ note: "状态-<label>-补充结论", expectedNoteVersion: 1 }`；
   - 清空便签：`{ note: null, expectedNoteVersion: 2 }`。
2. 对每一条记录调用
   `GET /v1/sessions/:id/note`、`GET /v1/sessions/:id/note/history`、`GET /v1/sessions/:id`
   与 `GET /v1/sessions?all=true`，校验返回投影。
3. 对仅存于 `State.runs` 的历史记录，再使用无歧义 ≥8 字符 UUID 前缀调用 `GET` /
   `PUT /v1/sessions/:prefix/note`，验证 `State.resolveRunId` 前缀解析链路。

## 预期结果

1. 全部 11 条记录的设置、修改与清空操作均返回
   `200 OK`，无一因运行态或历史态被拒绝：
   - 设置后 `noteVersion === 1`、`changed === true`；
   - 修改后 `noteVersion === 2`、`changed === true`；
   - 清空后
     `note === null`、`noteVersion === 3`、`noteUpdatedAt !== null`、`changed === true`。
2. 每条记录的 `GET /v1/sessions/:id/note/history`
   返回完整 3 条事件（`seq = 3, 2, 1`），`previousNote`/`nextNote` 准确呈现
   `null → 初次记录 → 补充结论 → null`。
3. 列表与详情接口对全部 11 条记录返回规范 UUID 及一致的
   `note`、`noteUpdatedAt`、`noteVersion`。
4. 历史记录通过无歧义 ≥8 字符前缀读写便签成功，响应中的 `sessionId`
   规范化为完整 UUID，且 `archived: true` 的历史记录未被视作只读封存。
