# TC-E05：跨类型目标分派（EMBED_NO_APP_BOUND、EMBED_NO_UI 与 web-app 句柄）

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（入口规范化与 Attach-or-Spawn 解析）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon 与特权父会话 `consoleSession`。
2. 准备四类目标夹具并记录子进程启动计数 `launchCount`：
   - `unboundBundleUri`：普通 Artifact Bundle，其 TID Schema 未绑定任何默认 Open
     App。
   - `headlessAppBundleUri`：绑定了一个启动后不注册任何 `ui://` 视图且无
     `webUrl` 的 Headless CLI App。
   - `runningHeadlessSession`：已在外部运行的无 UI CLI
     Session（`views.length === 0 && webUrl === null`）。
   - `runningWebAppSession`：已在外部运行的 `web-app-sdk`
     应用 Session（`views.length === 0 && webUrl !== null`，使用 Web
     App 协议而非 MCP `ui://`）。

## 测试步骤

1. 重置 `launchCount = 0`，调用
   `openEmbed(consoleSession.id, { kind: "target", target: unboundBundleUri })`（不传
   `appCid`）。
2. 调用
   `openEmbed(consoleSession.id, { kind: "target", target: headlessAppBundleUri })`，观察返回错误与后台进程表。
3. 调用
   `openEmbed(consoleSession.id, { kind: "session", sessionId: runningHeadlessSession.id })`，检查返回句柄分支。
4. 调用
   `openEmbed(consoleSession.id, { kind: "session", sessionId: runningWebAppSession.id })`，检查返回句柄分支并验证不会向其发送 MCP
   Apps JSON-RPC 消息。

## 预期结果

1. 对
   `unboundBundleUri`：**前置拦截不启动任何进程**（`launchCount === 0`），直接抛出/返回错误码
   `EMBED_NO_APP_BOUND`（若 Bundle 存在 `schemaCid` 则附带该上下文）。
2. 对 `headlessAppBundleUri`：启动后检测到无任何 `ui://` 视图，返回错误码
   `EMBED_NO_UI`，并且 Daemon
   **在返回前自动回收**该无 UI 临时子进程，`SessionRegistry`
   中不残留活跃孤儿进程。
3. 对 `runningHeadlessSession`：按 `uiKind` 判别返回
   `EmbedHeadlessSessionHandle`（`uiKind: "none"`），仅包含基础字段
   `embedId`、`childSessionId`、`attachMode: "attach"`、`status`、`readOnly`，不存在
   `viewUri` / `frameUrl` / `embedShellUrl` / `webUrl` 字段。
4. 对 `runningWebAppSession`：返回
   `EmbedWebAppSessionHandle`（`uiKind: "web-app"`），必含基础字段与非空
   `webUrl`，不包含 `viewUri` / `frameUrl` / `embedShellUrl` 字段；尝试经
   `handleEmbedRpc` 向该句柄发 MCP `ui/initialize` 或视图调用时被拒绝，绝不向
   `web-app-sdk` 目标误发 MCP Apps JSON-RPC。
