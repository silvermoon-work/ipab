# `auto-02-cli-register-channel-identity`：CLI 通道与 HTTP 注册身份收敛

- **用例 ID**：`auto-02-cli-register-channel-identity`
- **分类**：实现测试（自动化）— 统一 Run / Session 身份与旧编号兼容迁移
- **映射验收 / 设计**：`AC-1`、`AC-2` / `Q1`、`Q5`
- **目标测试套件**：`apps/cli/test/daemon-session-registry.test.ts`、`apps/cli/test/daemon-api.test.ts`

## 前置条件

1. 在隔离临时 `stateDir` 中启动 `DaemonService`（含 `SessionRegistry` 与
   `State`）及鉴权 HTTP 处理器。
2. 准备合法 UUID 夹具：`channelRunId`、`httpRunId`、`explicitUuid`、`mismatchUuid`（互不相同）。

## 操作步骤

1. **CLI 通道注册（带 `runId`）**：调用
   `SessionRegistry.registerCliChannelSession({ runId: channelRunId, ... })`（及
   `handleRunChannelOpen` 路径），省略 `sessionId`；再测试显式传入
   `sessionId: channelRunId` 与不相等的 `sessionId: mismatchUuid`。
2. **HTTP 注册（带 `runId`）**：发送 `POST /v1/sessions/register`，请求体携带
   `{ runId: httpRunId, ... }`（不传 `sessionId`）。
3. **HTTP 注册（仅传有效 UUID `sessionId`，不传 `runId`）**：发送
   `POST /v1/sessions/register`，请求体携带
   `{ sessionId: explicitUuid, ... }`（`runId` 省略或为 `null`）。
4. **HTTP 注册（既不传 `runId` 也不传 `sessionId`）**：发送
   `POST /v1/sessions/register`，两者均省略。
5. **HTTP 注册（`runId` 与 `sessionId` 同时传入且不相等）**：发送
   `POST /v1/sessions/register`，请求体携带
   `{ runId: httpRunId, sessionId: mismatchUuid, ... }`。
6. 查询 `state.sqlite` 的 `runs` 表，检查步骤 3、4 是否产生了任何虚假
   `RunRecord`。

## 预期结果

1. 步骤 1 中省略 `sessionId` 或传入 `sessionId === channelRunId` 时均返回
   `sessionId === channelRunId`、`runId === channelRunId`；传入不相等的
   `sessionId` 时明确报错（`VALIDATION_ERROR`）而非静默分配 `sN`。
2. 步骤 2 返回 `200`/`201`，响应中 `sessionId === httpRunId` 且
   `runId === httpRunId`。
3. 步骤 3 返回成功，响应中 `sessionId === explicitUuid`、`runId === null`。
4. 步骤 4 返回成功，响应中 `sessionId` 匹配 RFC 4122 UUID 正则
   `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`（非
   `sN`），且 `runId === null`。
5. 步骤 5 返回 HTTP `400 Bad Request`，错误码
   `code === "VALIDATION_ERROR"`，且注册表未新增任何记录。
6. 步骤 6 断言 `SELECT COUNT(*) FROM runs WHERE id IN (?, ?)` 对步骤 3 的
   `explicitUuid` 与步骤 4 生成的 UUID 均为 `0`，确认**未伪造**任何
   `RunRecord`。
