# `auto-04-sessions-json-v1-v2-migration`：`sessions.json` v1/v2 向 v3 确定性迁移

- **用例 ID**：`auto-04-sessions-json-v1-v2-migration`
- **分类**：实现测试（自动化）— 统一 Run / Session 身份与旧编号兼容迁移
- **映射验收 / 设计**：`AC-2` / `Q5`
- **目标测试套件**：`apps/cli/test/daemon-session-registry.test.ts`、`apps/cli/test/daemon-session-registry-branches.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中准备 `State`（仅预置带 `runId` 记录对应的 `runs`
   行）并分别构造多组 `sessions.json` 夹具：
   - **夹具 1（v2 混合记录）**：含 `nextSessionNumber: 12` 及 5 条记录：
     - `s1`：`runId = uuidA`（正常带 `runId` 的旧记录）；
     - `s2` 与 `s3`：均指向同一 `runId = uuidDup`（`s2` 的 `updatedAt` 较旧且为
       `starting`，`s3` 的 `updatedAt` 较新且为 `finished`）；
     - `s4`：`runId = null`、`openedAt = "2026-12-01T00:00:00.000Z"`（缺 `runId`
       的旧式 `sN`）；
     - `existingUuid`：`runId = null`、`sessionId` 本身已是合法 UUID。
   - **夹具 2（v1 格式）**：`v: 1` 含带 `runId` 与缺 `runId` 的旧 `sN` 记录。
   - **夹具 3（损坏记录）**：含非法 JSON 或缺失必填字段 / 损坏结构的记录。
   - **夹具 4（回写失败）**：在迁移写盘阶段注入原子写失败（如只读目录或 mock 持久化失败）。

## 操作步骤

1. 使用夹具 1 启动 `SessionRegistry.init()`，读取内存快照与回写后的
   `sessions.json`，并检验 `State.runs` 表行数。
2. 对与夹具 1 完全相同的 `v: 2` 副本在另一隔离目录再次执行
   `SessionRegistry.init()`，比较两次对 `s4` 派生出的规范 `sessionId`，并与手算
   `SHA-256("ipab:legacy-session:v1:s4:2026-12-01T00:00:00.000Z")` 的 RFC 4122
   v5 位（`0x50` / variant `0x80`）结果比对。
3. 使用夹具 2（`v: 1`）执行
   `SessionRegistry.init()`，检查迁移结果与回写文件版本。
4. 使用夹具 3 执行 `SessionRegistry.init()`，捕获异常并检查原 `sessions.json`
   文件内容。
5. 使用夹具 4 执行 `SessionRegistry.init()`，捕获异常并确认 `init()`
   未进入半迁移可用态。

## 预期结果

1. 夹具 1 迁移后回写 `sessions.json` 为 `v: 3` 且不含 `nextSessionNumber`：
   - `s1` 规范
     `sessionId === uuidA`，`legacySessionId === "s1"`，未重新生成新 UUID；
   - `s2` 与 `s3` 合并为一条规范记录 `sessionId === uuidDup`，保留较新的 `s3`
     状态与数据，`resolveSessionId("s2")` 与 `resolveSessionId("s3")` 均解析为
     `uuidDup`；
   - `s4` 获得符合 RFC
     4122 格式且 version=5、variant=RFC4122 的确定性 UUID，`legacySessionId === "s4"`，`runId === null`；
   - `existingUuid` 保持原 UUID、`legacySessionId === null`、`runId === null`；
   - `State.runs` 表未新增任何对应 `s4` 或 `existingUuid` 的伪造 `RunRecord`。
2. 步骤 2 中两次独立迁移对 `s4` 派生的 UUID
   **完全一致**，且与规范 SHA-256 派生公式计算值逐位一致。
3. 夹具 2（`v: 1`）按同等规则成功迁移并持久化为 `v: 3`。
4. 夹具 3 显式抛出
   `SessionRegistryError`（`code === "INVALID_SESSION_STATE"`），原
   `sessions.json` 未被清空或静默覆盖。
5. 夹具 4 显式向上抛出
   `INVALID_SESSION_STATE`（或回写失败错误），不静默吞错或以半迁移状态继续运行。
