# TC-E02：特权父会话按 sessionId 直接 Attach 运行中 open/exec 会话与纯 HTTP(S) 句柄返回

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（入口规范化与 Attach-or-Spawn 解析）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon（`SessionRegistry` + `EmbedSessionManager` +
   `DaemonHttpServer` 监听 `http://127.0.0.1:<port>`）。
2. 已存在特权父会话 `consoleSession`（`builtin://console`，持有 `ConsoleGrant`
   权限 `"embed-session"`，`embedDepth === 0`）。
3. 系统中已运行三个外部启动的 MCP App Active Session：
   - `openNoteSession`：`mode: "open"`，多文件前端资产包 CID 为
     `childAssetsCid`，主视图入口为 `index.html`，`supportsOpenSave: true`。
   - `execToolSession`：`mode: "exec"`，多文件独立 MCP
     App，无 Open 保存概念（`supportsOpenSave: false`）。
   - `inlineHtmlSession`：旧式内联 HTML MCP App，存在 `ui://`
     视图但无多文件资产目录（未注册 `assetsBundleCid`）。

## 测试步骤

1. 以 `consoleSession` 身份分别调用
   `embedSessionManager.openEmbed(consoleSession.id, { kind: "session", sessionId })`，依次 Attach 到
   `openNoteSession`、`execToolSession` 与 `inlineHtmlSession`。
2. 检查返回的三个 `EmbedSessionHandle` 的全部属性键集合与值。
3. 对三个句柄返回的 `frameUrl` 分别发起 `GET`
   请求，检查 HTTP 状态码、`Content-Type` 与正文内容。
4. 检查三个目标子会话在 `SessionRegistry` 中的 `embeddedViewports`、`embedDepth`
   与 `ephemeralLifecycle` 状态，以及 `consoleSession.childEmbedIds`。

## 预期结果

1. 三个调用均成功返回 `uiKind: "mcp-app"` 判别分支的
   `EmbedMcpAppSessionHandle`，且共同满足：
   - `embedId` 匹配 `/^emb_[0-9a-f]{32}$/`（128-bit 随机熵）且三次调用互不相同；
   - `attachMode === "attach"`；
   - `status === "active"`、`readOnly === false`；
   - 必含非空 `viewUri`、`frameUrl`、`embedShellUrl`、`webUrl` 与布尔值
     `prefersBorder`。
2. **Open 协议解耦断言**：三个句柄对象均**不包含** `dirty`、`confirmedCid` 或
   `pendingDraft`
   键（`"dirty" in handle === false && "confirmedCid" in handle === false`），无论是
   `open` 还是 `exec` 会话均严格保持纯粹 `EmbedSessionHandleBase`。
3. **100% HTTP(S) `/ui/r/` 挂载断言**：
   - `openNoteSession` 与 `execToolSession` 的 `frameUrl` 均为
     `http://127.0.0.1:<port>/ui/r/<childAssetsCid>/<entry>`；
   - `inlineHtmlSession`
     的内联 HTML 视图已被 Daemon 物化为内容寻址只读静态条目，其 `frameUrl` 为
     `http://127.0.0.1:<port>/ui/r/<viewHtmlCid>/index.html`（不为 `null` /
     `undefined`，不使用 `srcdoc`，且不存在任何 `embed_fetch_html` 路径）；
   - 对三个 `frameUrl` 发起 `GET` 均返回 `200 OK` 且 `Content-Type` 为
     `text/html`，返回对应子视图 HTML 内容，且 URL 中不含任何鉴权 Token。
4. `embedShellUrl` 格式为
   `http://127.0.0.1:<port>/ui/sessions/<childSessionId>/embed?embedToken=<token>`。
5. 三个目标子会话的 `embeddedViewports` 均包含对应
   `embedId`，`ephemeralLifecycle.kind === "managed"` 未被篡改，有效
   `embedDepth === 1`，且 `consoleSession.childEmbedIds` 包含全部 3 个
   `embedId`。
