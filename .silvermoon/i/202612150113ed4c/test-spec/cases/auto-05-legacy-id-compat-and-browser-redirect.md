# `auto-05-legacy-id-compat-and-browser-redirect`：旧 `sN` 查找兼容与浏览器宿主 302 重定向

- **用例 ID**：`auto-05-legacy-id-compat-and-browser-redirect`
- **分类**：实现测试（自动化）— 统一 Run / Session 身份与旧编号兼容迁移
- **映射验收 / 设计**：`AC-2`、`AC-8` / `Q5`
- **目标测试套件**：`apps/cli/test/daemon-browser-host.test.ts`、`apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/system-console.test.ts`

## 前置条件

1. 从包含旧记录 `{ sessionId: "s7", runId: canonicalUuid, ... }` 的
   `sessions.json` v2 完成 `SessionRegistry.init()`
   迁移（`legacySessionId = "s7"`，`sessionId = canonicalUuid`），并获取有效浏览器宿主
   `uiToken`。
2. 同步准备第二个不同会话 `s8` →
   `otherUuid`，验证不会误指其他对象；同时初始化 Daemon HTTP、Daemon
   MCP、嵌入宿主及 `SystemConsoleService`。

## 操作步骤

1. **HTTP / CLI / MCP 兼容解析**：分别传入 `"s7"` 调用：
   - `GET /v1/sessions/s7`
   - `GET /v1/sessions/s7/note` 与
     `PUT /v1/sessions/s7/note`（`{ note: "通过旧编号写入", expectedNoteVersion: 0 }`）
   - `GET /v1/sessions/${canonicalUuid}/note`
   - MCP `session_inspect({ sessionId: "s7" })` 与
     `session_note_history({ sessionId: "s7" })`
2. **嵌入引用兼容**：在另一父会话中调用
   `embedOpen({ kind: "session", sessionId: "s7" })`。
3. **System Console 兼容**：调用
   `SystemConsoleService.resolveControlTarget("s7")` 与 `sessionDetail("s7")`。
4. **浏览器宿主 302 重定向与子路由**：
   - 请求 `GET /ui/sessions/s7?token=${uiToken}`（有效 token）；
   - 请求 `GET /ui/sessions/s7?token=invalid-token`（无效 token）；
   - 请求 `GET /ui/sessions/s7/status`（携带规范鉴权凭证）。
5. **显式删除后旧别名失效**：对 `canonicalUuid`（或通过 `"s7"`）执行
   `session rm`（`removeSession`），随后再次调用
   `resolveSessionId("s7")`、`GET /v1/sessions/s7`、`GET /v1/sessions/s7/note`
   与 `GET /ui/sessions/s7?token=${uiToken}`。

## 预期结果

1. 步骤 1 中所有入口均成功定位到 `canonicalUuid`，响应体中的 `sessionId`
   字段全部规范化为 `canonicalUuid`（非 `"s7"`）；通过 `"s7"` 写入的便签与通过
   `canonicalUuid` 读取的结果完全一致（同一 `session_notes` 主键）。
2. 步骤 2 `embedOpen` 返回的
   `EmbedSessionHandle.childSessionId === canonicalUuid`（不误指 `otherUuid`）。
3. 步骤 3 `resolveControlTarget` 与 `sessionDetail` 成功定位目标，返回的
   `session.sessionId === canonicalUuid`（可选只读字段保留
   `legacySessionId: "s7"`）。
4. 步骤 4 中：
   - 有效 token 访问 `/ui/sessions/s7?token=${uiToken}` 返回
     `302 Found`，`Location` 头为
     `/ui/sessions/${encodeURIComponent(canonicalUuid)}?token=${encodeURIComponent(uiToken)}`；
   - 无效 token 拒绝重定向（返回既有 `401`/`403` 鉴权错误）；
   - 子路由 `/ui/sessions/s7/status` 透明解析到 `canonicalUuid` 正常响应。
5. 步骤 5 显式删除后，`legacyIdToCanonical` 中 `"s7"`
   映射被同步移除，`resolveSessionId("s7")` 返回 `null`，HTTP
   / 便签 / 浏览器宿主对 `"s7"` 的所有请求立即返回
   `404 SESSION_NOT_FOUND`（绝不命中 `otherUuid`）。
