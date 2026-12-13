# 补充设计：跨宿主兼容、CSP/CORS 组合、自动降级状态机与宿主收敛

> 本文件是 `technical-spec` 阶段的补充设计，逐条回应 `research-scope` 中标记为
> `[ ]` 的 4 个补充调研问题。核心的基于 Assets Bundle
> CID 的 HTTP 只读静态资源路由设计见 [Spec.md](./Spec.md)。

---

## 其他补充问题（调研结果与设计方案）

### 补充问题 1：主流 MCP Host 对 `frameDomains` 本地回环与 Daemon 动态端口缓存的实际支持情况如何？

#### 调研事实（基于源码实证）

1. **VS Code（`microsoft/vscode` `chatMcpAppModel.ts`）**：
   - `_injectPreamble` 将资源的 `_meta.ui.csp.frameDomains` 直接拼入
     `<meta http-equiv="Content-Security-Policy">` 的 `frame-src` 指令中；
   - `cleanDomains` 仅做 HTML 字符转义（`& < > "`），**允许**
     `http://127.0.0.1:*`（标准 W3C CSP3 通配端口语法）；
   - VS Code Desktop 运行于 Electron/Chromium，将 `127.0.0.1`
     视为安全回环上下文（potentially trustworthy
     origin），不触发 HTTPS→HTTP 混合内容拦截。
2. **Claude Desktop / 云端 Web Host**：
   - 桌面版（Electron）遵循标准 CSP3 `frame-src`，但不同版本对 `http://` 与 `:*`
     的校验策略可能收紧；
   - 云端 Web 版（如 `claude.ai`、VS Code Web）处于 `https://`
     远端页面，无法访问用户本机回环或被 Private Network Access 拦截。
3. **宿主缓存 `ui://ipab/session-host` 带来的端口漂移问题**：
   - 主流 Host 会缓存 `ui://ipab/session-host` 的 HTML 与
     `_meta.ui.csp`（重启宿主前不重新 `resources/read`）；
   - IPAB Daemon 使用动态端口（`port: 0`）。若 `SESSION_HOST_CSP.frameDomains`
     写死具体端口，Daemon 重启换端口后宿主缓存的旧 CSP 会拦截新端口。

#### 设计结论

1. **薄壳 `SESSION_HOST_CSP` 声明**：
   ```ts
   export const SESSION_HOST_CSP: SessionHostCsp = Object.freeze({
     connectDomains: Object.freeze([]),
     resourceDomains: Object.freeze([]),
     frameDomains: Object.freeze(["http://127.0.0.1:*"]),
     baseUriDomains: Object.freeze([]),
   });
   ```
   - 仅放行
     `http://127.0.0.1:*`（不放行任意外部域名），**天然免疫 Daemon 重启换端口 + 宿主缓存**；
   - `connectDomains`、`resourceDomains`、`baseUriDomains`
     仍全部为空数组，薄壳自身保持零外链。
2. **兜底保障**：若某宿主拒绝解析 `http://127.0.0.1:*`
   而拦截内层 iframe，由补充问题 3 的自动降级机制无缝回退到 `srcdoc`。

---

### 补充问题 2：内层 iframe 保持 `sandbox="allow-scripts allow-forms"`（不加 `allow-same-origin`）时，现代 Web 能力所需的 HTTP 响应头如何组合？

#### 调研事实（关键机制）

1. **为什么严禁给内层 iframe 加 `allow-same-origin`**：
   - **对 CLI 浏览器伪 Host（`daemon-browser-host.ts`）是致命逃逸红线**：浏览器伪 Host 外层页本身运行在同一个
     `http://127.0.0.1:<port>` 上并持有 `ipab_ui_session` Cookie；若内层 App
     iframe 获得 `allow-same-origin`，不可信 App JS 可直接操作
     `window.parent.document` 或带 Cookie 直调
     `/ui/sessions/:id/rpc`，沙箱被彻底穿透；
   - **对 `srcdoc` 降级路径是 VS Code 兼容性红线**：`srcdoc` 加
     `allow-same-origin` 会与外层 `vscode-webview://` 同源，触发 VS Code
     `postMessageRehoist` 将内层消息的 `event.source` 错误改写为
     `window.parent`；
   - **因此统一保持 `sandbox="allow-scripts allow-forms"`（无
     `allow-same-origin`）**，使内层始终处于唯一不透明源（`window.origin === "null"`），浏览器从底层禁止其访问 Cookie
     / `localStorage` / 同端口控制面 DOM。
2. **`window.origin === "null"` 对相对路径 ESM / Worker / WASM 的精确影响**：
   - 当 `window.origin === "null"` 时，CSP 中的 `'self'` **匹配不到
     `http://127.0.0.1:<port>`**！必须把具体回环 Origin
     `http://127.0.0.1:<port>` 显式写入 CSP 的 `script-src` / `style-src` /
     `img-src` / `font-src` / `media-src` / `worker-src` / `connect-src`；
   - `<script type="module" src="./main.js">` 与 `import("./chunk.js")` 在
     `origin === "null"` 下会发带 `Origin: null` 的 CORS 请求，因此
     `/ui/r/:assetsBundleCid/*` 响应必须附带
     `Access-Control-Allow-Origin: *`（且绝不设置
     `Access-Control-Allow-Credentials`）。

#### 推荐的 `/ui/r/:assetsBundleCid/*` HTTP 响应头组合

```http
Content-Type: <strict-mime-from-whitelist>
Cache-Control: private, max-age=31536000, immutable
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET, HEAD, OPTIONS
Content-Security-Policy:
  default-src 'none';
  script-src 'unsafe-inline' 'wasm-unsafe-eval' http://127.0.0.1:<port>;
  style-src 'unsafe-inline' http://127.0.0.1:<port>;
  img-src data: blob: http://127.0.0.1:<port>;
  font-src data: http://127.0.0.1:<port>;
  media-src data: blob: http://127.0.0.1:<port>;
  worker-src blob: http://127.0.0.1:<port>;
  connect-src http://127.0.0.1:<port>;
  frame-src 'none';
  object-src 'none';
  base-uri 'none';
  form-action 'none'
```

**关键安全说明**：

- **使用 `'wasm-unsafe-eval'` 而非
  `'unsafe-eval'`**：放行 WebAssembly 编译/实例化，仍禁止 `eval()` 和
  `new Function()`；
- **`connect-src` 仅限定本机回环**：允许前端 `fetch("./pkg/core.wasm")` 或
  `fetch("./data.json")` 读取同包静态资产；由于 `/ui/sessions/:sessionId/rpc`
  要求 `HttpOnly; SameSite=Strict` Cookie +
  `Origin: http://127.0.0.1:<port>`（而内层 iframe 为 `Origin: null`
  且无 Cookie），内层无法以任何方式调用 Daemon 控制面或 RPC API；
- **`validateOfflineViewMeta` 保持不变**：子 App 仍不允许声明外部公网
  `connectDomains` / `resourceDomains`，保持 IPAB 离线自包含不变量。

---

### 补充问题 3：薄壳从 HTTP iframe 自动降级到 `srcdoc` 的状态机与超时设计

#### 状态流转

```text
IDLE
  │ 收到 tool-result (含 sessionId，可能已直接带 frameUrl)
  ▼
RESOLVE_ENTRY
  │
  ├─ 若存在合法 frameUrl (http://127.0.0.1:<port>/ui/r/<cid>/<entry>) 且 !httpFrameBlocked
  │    ▼
  │  MOUNTING_HTTP
  │    - 设 frame.removeAttribute("srcdoc"); frame.src = frameUrl;
  │    - 启动短超时计时器 httpFallbackTimer (建议 2500ms)
  │    - 监听外层 window securitypolicyviolation（若 blockedURI 命中 frameUrl 或 frame-src，立即降级，不等满 2500ms）
  │    - 收到内层 ui/initialize → 清除计时器，进入 MOUNTED_HTTP
  │    - 触发 error / CSP violation / 2500ms 超时未收到 ui/initialize → 标记降级，进入 FETCHING_SRCDOC
  │
  └─ 若无 frameUrl、已标记 httpFrameBlocked 或从 MOUNTING_HTTP 降级
       ▼
     FETCHING_SRCDOC → MOUNTING_SRCDOC
       - 按需调用 session_ui_fetch 获取静态入口 HTML
       - 设 frame.removeAttribute("src"); frame.srcdoc = html;
       - 启动现有 mountTimer (10000ms)
       - 收到内层 ui/initialize → 进入 MOUNTED_SRCDOC
       - 超时/报错 → reportFrameError()，显示 webUrl 兜底条
```

#### 防重复初始化与状态一致性

- 每次挂载或降级递增 `mountGeneration`，仅响应当前代际的超时回调与消息；
- 在 `MOUNTING_HTTP` → `MOUNTING_SRCDOC` 切换瞬间，若内层尚未完成
  `ui/initialize`，`pendingToolInput` 与 `pendingToolResult`
  仍保留在薄壳闭包中，降级后由 `srcdoc` 内层完成 `ui/notifications/initialized`
  时一次性回放，**不丢失初始数据，也不会触发两次初始化**；
- **同宿主会话记忆**：若同一薄壳实例内某次 HTTP 挂载因 CSP
  `securitypolicyviolation` 明确失败，记录
  `httpFrameBlocked = true`，后续同实例切换视图或复用时直接走
  `srcdoc`，消除每次 2.5 秒的无效等待。

---

### 补充问题 4：CLI 浏览器伪 Host 与薄壳如何复用同一套 `/ui/r/:assetsBundleCid/` 路由？

#### 统一复用方案

1. **公共只读路由挂载**：在 `daemon-browser-host.ts`（或拆分的
   `daemon-static-assets.ts`）中实现 `/ui/r/:assetsBundleCid/*`
   只读处理器，仅依赖 `SessionRegistry.hasActiveAssetBundleCid(cid)`
   与本地 Store 读取能力，在 `cli-daemon.ts` / `swarm.ts` 中统一挂载。
2. **CLI 浏览器伪 Host（`daemon-browser-host.ts`）对齐**：
   - `GET /ui/sessions/:sessionId`
     渲染外层壳页面时，读取该 Session 解析出的静态入口 `framePath`（如
     `/ui/r/<assetsBundleCid>/viewer.html`），将
     `<iframe id="app-frame" sandbox="allow-scripts allow-forms" src="<framePath>">`
     指向统一只读 CID 路由；
   - 多视图 Tab 切换时，前端直接将 `frame.src` 切换为对应视图的
     `/ui/r/<assetsBundleCid>/<entryPath>`；
   - **外层伪 Host 页面的职责不变**：继续使用 `HttpOnly; SameSite=Strict`
     Cookie + `X-IPAB-UI-RPC` 头调用 `/ui/sessions/:sessionId/rpc`、`/status`
     与 SSE `/events`，并通过 `postMessage` 桥接内层 iframe。
3. **MCP 薄壳（`daemon-mcp-shell.ts`）对齐**：
   - 优先将
     `<iframe id="ipab-app-frame" sandbox="allow-scripts allow-forms" src="<frameUrl>">`
     指向同一个 `http://127.0.0.1:<port>/ui/r/<assetsBundleCid>/<entryPath>`；
   - **外层薄壳的职责不变**：继续通过 MCP
     Tools（`session_ui_call`、`session_ui_read_resource`、`session_ui_wait`）与外层 Host 交互并
     `postMessage` 桥接内层 iframe。
4. **遗留 `/ui/sessions/:sessionId/view` 兼容**：仅当某测试/Mock
   Session 未关联不可变 `assetsBundleCid` 时回退保留原
   `/ui/sessions/:sessionId/view` 路径，确保既有集成测试零回归。
