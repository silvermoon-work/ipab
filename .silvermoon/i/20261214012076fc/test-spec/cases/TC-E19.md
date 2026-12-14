# TC-E19：Surface B 单作用域 embedToken 严格路径隔离与即时吊销关闭 SSE

> 所属模块：Daemon 静态资产 CSP 与无 Chrome 嵌入壳（Surface
> B 无 Chrome 嵌入端点与单作用域 Token）
> 建议测试落点：`apps/cli/test/daemon-browser-host.test.ts`

## 前置条件

1. 已启动 `DaemonHttpServer` 与 `EmbedSessionManager`。
2. 存在两个运行中的子会话 `childA` 与 `childB`，父会话 `consoleSession` 为
   `childA` 创建了嵌入句柄 `handleA`，并提取 Surface B 的 `embedTokenA`。
3. 验证内存 `EmbedAttachment.surfaceToken`
   存的是 SHA-256 哈希（`{ kind: "scoped-token", tokenHash, expiresAtMs }`），绝不以明文存储。

## 测试步骤

1. 使用 `embedTokenA` 正常访问：
   - `GET /ui/sessions/<childA>/embed?embedToken=<embedTokenA>`；
   - 建立 SSE 长连接 `GET /ui/sessions/<childA>/embed/events`（携带
     `embedTokenA`）；
   - 发送 `POST /ui/sessions/<childA>/embed/rpc`（携带
     `X-IPAB-Embed-Token: <embedTokenA>` 与 `X-IPAB-UI-RPC: 1`）。
2. 尝试越界使用 `embedTokenA` 访问非授权端点：
   - `GET /ui/sessions/<childA>`（完整独立管理页）；
   - `POST /ui/sessions/<childA>/close`（会话关闭端点）；
   - `GET /ui/sessions/<childB>/embed?embedToken=<embedTokenA>`（另一会话的嵌入端点）；
   - `POST /ui/sessions/<childA>/embed/rpc` 缺少 `X-IPAB-UI-RPC: 1` 请求头；
   - 使用篡改 1 字符的错误 Token 请求 `/embed`。
3. 调用
   `detachEmbed(consoleSession.id, { embedId: handleA.embedId })`（并在另一组重复子会话关闭与父会话关闭场景），观察已打开的 SSE 连接与后续重放请求。

## 预期结果

1. 步骤 1 的三个合法单作用域端点全部成功响应（`200 OK`）；合法 `/embed/rpc`
   调用会刷新 `surfaceToken.expiresAtMs` 滑动窗口。
2. 步骤 2 的全部越界与非法请求均被严格拒绝：
   - 访问独立 `/ui/sessions/<childA>`、`/close` 返回 `401` 或 `403`（绝不将
     `embedToken` 视为完整会话凭证）；
   - 跨 `sessionId` 访问 `childB` 的 `/embed` 返回 `403`；
   - 缺失 `X-IPAB-UI-RPC: 1` 或错误 Token 均返回 `403`。
3. 步骤 3 执行 `detachEmbed`（或父/子会话关闭）后：
   - `attachment.surfaceToken` 立即重置为 `{ kind: "none" }` 并移除附着记录；
   - 正在进行的 `/embed/events` SSE 流立即收到 `event: embed_revoked`
     后由服务端主动关闭（`response.end()`）；
   - 随后继续使用 `embedTokenA` 请求 `/embed`、`/embed/events`、`/embed/rpc`
     全部返回 `403`（错误码 `EMBED_REVOKED`）。
