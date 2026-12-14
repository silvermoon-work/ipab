# TC-E18：GET /ui/sessions/:id/embed 无 Chrome 壳、强安全响应头与 replaceState 剥离

> 所属模块：Daemon 静态资产 CSP 与无 Chrome 嵌入壳（Surface
> B 无 Chrome 嵌入端点与单作用域 Token）
> 建议测试落点：`apps/cli/test/daemon-browser-host.test.ts`

## 前置条件

1. 已启动 `DaemonHttpServer` 与 `EmbedSessionManager`。
2. 特权父会话 `consoleSession` 已成功打开指向多文件 MCP App `childSession`
   的嵌入句柄 `handle`（获得
   `handle.embedShellUrl = http://127.0.0.1:<port>/ui/sessions/<childSessionId>/embed?embedToken=<rawToken>`）。

## 测试步骤

1. 向 `handle.embedShellUrl` 发起 `GET`
   请求，捕获 HTTP 状态码、全部响应头与 HTML 正文。
2. 解析返回的 HTML DOM 结构，检查顶部栏、按钮与内部子 `<iframe>` 属性。
3. 在 jsdom / 浏览器沙箱上下文中检查内联启动脚本（带有 `nonce`）是否包含并执行
   `window.history.replaceState` 剥离 `embedToken` 查询参数。
4. 核对响应头安全策略集合。

## 预期结果

1. HTTP 状态码为 `200 OK`，`Content-Type` 为 `text/html; charset=utf-8`。
2. **无 Chrome 壳断言**：
   - HTML 中**不包含** `<header class="host-bar">`、外层「Close
     Session」按钮及外层 Draft Banner；
   - 主体铺满单一
     `<iframe id="app-frame" sandbox="allow-scripts allow-forms" src="/ui/r/<childAssetsCid>/<entry>">`（**绝不含**
     `allow-same-origin`）。
3. **强制响应头断言**：
   - `Content-Security-Policy` 包含
     `default-src 'none'`、`script-src 'nonce-<nonce>'`、`connect-src 'self'`、`frame-ancestors 'self'`、`base-uri 'none'`、`form-action 'none'`（绝不含
     `frame-ancestors *`）；
   - `X-Frame-Options: SAMEORIGIN`；
   - `Cache-Control: no-store`；
   - `Referrer-Policy: no-referrer`；
   - `X-Content-Type-Options: nosniff`。
4. **防历史泄漏断言**：内联 `<script nonce="...">` 在初始化阶段立即调用
   `window.history.replaceState(null, "", ...)` 将 URL 中的 `?embedToken=...`
   剥离（执行后 `location.search` 不再含 `embedToken`），且后续 `/embed/rpc`
   请求通过请求头 `X-IPAB-Embed-Token` + `X-IPAB-UI-RPC: 1` 传递凭证。
