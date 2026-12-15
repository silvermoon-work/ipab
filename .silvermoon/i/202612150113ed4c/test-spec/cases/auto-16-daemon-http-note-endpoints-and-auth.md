# auto-16：Daemon HTTP 便签接口契约与既有鉴权复用

- **用例 ID**：`auto-16-daemon-http-note-endpoints-and-auth`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-3`、`AC-5`、`AC-6`、`AC-7` / `Q2`、`Q3`、`Q7`
- **目标测试套件**：`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/daemon.test.ts`

## 前置条件

- 已通过测试 Daemon HTTP Server 启动真实 loopback 服务，配置有效 `Bearer`
  token。
- 已准备：
  1. 活跃会话 `S_uuid`（规范 UUID，含旧别名 `legacySessionId = "s1"`）；
  2. 两条历史 Run 记录 `R_amb1`、`R_amb2`，二者拥有相同 8 字符前缀（如
     `aaaaaaaa-1111-...` 与 `aaaaaaaa-2222-...`）。

## 操作步骤

1. **复用既有鉴权管道校验**：
   - 分别对
     `GET /v1/sessions/${S_uuid}/note`、`PUT /v1/sessions/${S_uuid}/note`、`GET /v1/sessions/${S_uuid}/note/history`
     发送：
     - 无 `Authorization` 头或错误 `Bearer` token；
     - 非法 `Host` 头（如 `evil.example:1234`）；
     - 跨站 `Origin` 头（如 `https://evil.example`）。
2. **正常读写、同值幂等与统一读投影**：
   - `GET /v1/sessions/${S_uuid}/note` 检查初始空态。
   - `PUT /v1/sessions/${S_uuid}/note`（`{ "note": "  第一条便签\r\n", "expectedNoteVersion": 0 }`）。
   - 使用旧别名发起
     `PUT /v1/sessions/s1/note`（`{ "note": "第一条便签", "expectedNoteVersion": 1 }`）触发同值幂等。
   - `PUT /v1/sessions/${S_uuid}/note`（`{ "note": null, "expectedNoteVersion": 1 }`）清空便签。
   - 调用 `GET /v1/sessions`、`GET /v1/sessions/${S_uuid}` 与
     `GET /v1/sessions/${S_uuid}/note/history?limit=1&order=desc`。
3. **错误状态码与载荷映射矩阵**：
   - 缺少 `expectedNoteVersion` 或传入负整数 / 非法控制字符
     `"\u0000"`：`PUT /v1/sessions/${S_uuid}/note`。
   - 超过 `4096` 码点或 `16384` UTF-8 字节：`PUT /v1/sessions/${S_uuid}/note`。
   - 过期版本 `expectedNoteVersion: 0`：`PUT /v1/sessions/${S_uuid}/note`。
   - 不存在的 UUID：`GET`/`PUT`
     `/v1/sessions/00000000-0000-4000-8000-000000000000/note`。
   - 歧义 8 字符前缀 `aaaaaaaa`：`GET /v1/sessions/aaaaaaaa/note`。
   - 非法历史查询参数（`limit=0`、`limit=201`、`order=sideways`、`order=asc&beforeSeq=2`、`beforeSeq=2&afterSeq=1`）：`GET /v1/sessions/${S_uuid}/note/history?...`。

## 预期结果

- 步骤 1 中，缺失/错误 Bearer 均返回 `401`；非法 `Host` 或跨站 `Origin` 均返回
  `403`，且不执行任何读/写便签逻辑。
- 步骤 2 中：
  - 初始 `GET` 返回
    `200`：`{ sessionId: S_uuid, note: null, noteUpdatedAt: null, noteVersion: 0 }`；
  - 首次 `PUT` 返回
    `200`：`changed: true`、`note: "第一条便签"`、`noteVersion: 1`、`event: { seq: 1, previousNote: null, nextNote: "第一条便签", createdAt }`；
  - 旧别名 `s1` 同值 `PUT` 返回
    `200`：`sessionId: S_uuid`、`changed: false`、`event: null`、`noteVersion: 1`
    且 `noteUpdatedAt` 不变；
  - 清空 `PUT` 返回 `200`：`note: null`、`noteVersion: 2`、`event.seq === 2`；
  - `GET /v1/sessions` 对应条目与 `GET /v1/sessions/${S_uuid}` 的 `session`
    均包含完全一致的 `note`、`noteUpdatedAt`、`noteVersion`；
  - `GET /note/history?limit=1&order=desc` 返回
    `200`：`totalEvents: 2`、`events` 仅含 `seq = 2`、`nextCursorSeq: 2`。
- 步骤 3 中，状态码与错误码逐一精确匹配：
  - 非法入参/非法历史参数 → `400 VALIDATION_ERROR`；
  - 超长正文 → `400 NOTE_TOO_LONG`；
  - 歧义前缀 → `400 AMBIGUOUS_SESSION_ID`；
  - 目标不存在 → `404 SESSION_NOT_FOUND`；
  - 版本冲突 → `409 NOTE_VERSION_CONFLICT` 且 `details` 包含
    `{ sessionId: S_uuid, expectedNoteVersion: 0, currentNoteVersion: 2, currentNote: null, currentNoteUpdatedAt }`。
