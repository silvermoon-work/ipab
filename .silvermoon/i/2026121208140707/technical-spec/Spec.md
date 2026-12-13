# 核心设计：基于 Assets Bundle CID 的只读静态资源 HTTP 路由设计

> 本文件是 `technical-spec` 阶段的核心设计，聚焦回答 `research-scope` 中标记为
> `[x]`（用户关注）的核心问题：**只读静态资源的 HTTP 路由如何设计**。其余 4 个补充调研问题见同目录
> [Supplemental.md](./Supplemental.md)。

---

## 用户关注的问题（调研结果与设计方案）

### 问题 1：只读静态资源的 HTTP 路由如何设计？

#### 1.1 方案选型与核心原则

围绕“只读静态资源路由如何寻址与鉴权”，评估了三种路线：

| 方案                                                            | 路由形态                           | 结论与取舍                                                                                                                                                   |
| --------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **方案 1（选定）：Assets Bundle CID + 活跃 Session 声明式放行** | `/ui/r/:assetsBundleCid/<relPath>` | **选定**。零新令牌概念、零状态维护、无 Cookie 兼容问题、天然跨 Session `immutable` 缓存、DAG 物理隔离 `app.cjs` 与用户文档                                   |
| 方案 2：路径 Capability Token                                   | `/ui/v/:viewToken/<relPath>`       | 需维护 Session×View 令牌表与生命周期吊销，且破坏跨 Session 浏览器缓存                                                                                        |
| 方案 3：首次 Token 换 `Set-Cookie`                              | `/ui/r/:cid/?t=...` → `Set-Cookie` | 跨站第三方 iframe 撞 `SameSite=None; Secure` + 3PCD 墙；无 `allow-same-origin` 下完全不带 Cookie；加 `allow-same-origin` 同端口会击穿 CLI 浏览器伪 Host 沙箱 |

同时确立两条铁律：

1. **HTTP 层严格只提供只读静态资源，无动态 HTML、无业务 API**：薄壳
   `ui://ipab/session-host` 仅来自 Daemon MCP
   `resources/read`；子 App 前端统一为纯静态 Assets Bundle（已核查仓库内
   `open-note`、`swarm-explorer`、`system-console`、`template-viewer`、`testcase-viewer`
   全部 5 个既有 App，100% 均直接读取 `resources/mcp/<entry>.html`
   纯静态文件），所有业务读写 100% 坚持走 MCP Tools（`postMessage` JSON-RPC）。
2. **只暴露活跃 Session 声明的前端 Assets Bundle CID，绝不沦为开放本地 IPFS
   Gateway**：通过“活跃 Session 实时查表”限定白名单范围，逻辑上等价于 Session 启动时逻辑 pin
   +1、退出时 pin -1，但实现上无需维护引用计数状态。

---

#### 1.2 目标路由设计：独立只读静态命名空间 `/ui/r/:assetsBundleCid/`

与控制面 `/ui/sessions/:sessionId/{rpc,status,events}`
彻底物理隔离，新增独立只读前缀 **`/ui/r/:assetsBundleCid/`**（`r` = read-only
static resource bundle）：

| HTTP 方法与路由                                   | 语义                                                                                                               | 返回内容                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `GET` / `HEAD` `/ui/r/:assetsBundleCid/`          | 目录根入口                                                                                                         | 读取该 Assets Bundle 根下 `index.html`（不存在则 `404`）         |
| `GET` / `HEAD` `/ui/r/:assetsBundleCid/<relPath>` | **入口 HTML 或相对路径子资源**（如 `viewer.html`、`console.html`、`assets/main.js`、`pkg/core.wasm`、`worker.js`） | 直接从本地不可变 Store 读取 `<assetsBundleCid>/<relPath>` 文件流 |
| `OPTIONS` `/ui/r/:assetsBundleCid/*`              | CORS 预检（支持 `origin === "null"` 沙箱下的 ESM/fetch）                                                           | `204 No Content` + 只读 CORS 头                                  |
| 其他所有方法（`POST`/`PUT`/`DELETE`/`PATCH`）     | **硬性拒绝**                                                                                                       | `405 Method Not Allowed`（`Allow: GET, HEAD, OPTIONS`）          |
| 访问目录节点（非 `<relPath> == ""` 且非文件）     | **禁止目录列举**                                                                                                   | `404 Not Found`（不提供目录索引，防止枚举文件结构）              |

**原生相对路径解析**：

- 例如入口 URL 为 `http://127.0.0.1:<port>/ui/r/bafybeixxx.../viewer.html`（或
  `/ui/r/bafybeixxx.../`）；
- 文档内任何相对引用（`./chunks/chart.js`、`./styles/app.css`、`./pkg/core.wasm`、`new URL("./worker.js", import.meta.url)`）都会被浏览器原生解析到
  `http://127.0.0.1:<port>/ui/r/bafybeixxx.../<path>`，**零 Cookie、零前端 URL 改写**。

---

#### 1.3 活跃 Session 声明与实时放行机制（无引用计数表）

不维护独立的 `refCount` 表或 `ViewStaticGrant` 令牌表，直接将
**活跃 Session 集合** 作为唯一真源：

1. **Session 启动/就绪时声明 `assetsBundleCids`**：
   - 在 `ManagedSession` 上新增只读/可声明字段：
     ```ts
     assetsBundleCids: readonly string[]; // 默认从 session.appCid 解析 resources/mcp 目录的规范化 CID（若存在）
     ```
   - 解析方式：当 Session 解析出不可变 `appCid` 时，Daemon 调用本地 Store 查询
     `appCid` 下 `resources/mcp` 子目录节点的 CID（例如
     `store.stat(appCid, "resources/mcp")` → 得到该目录的 UnixFS CID
     `assetsBundleCid`），记录到该 Session 的 `assetsBundleCids`
     中（预留数组形态，便于未来一个 Session 挂载多个静态前端资产包，如主 App
     Bundle + 只读 Block Renderer Bundle）。
   - **DAG 物理隔离保证**：记录进 `assetsBundleCids` 的是 **`resources/mcp`
     子树的根 CID**，而不是整个 App Bundle 的 `appCid`！因此该 CID 对应的 UnixFS
     DAG 中**物理上根本不存在** `app.cjs`、`ipab.yaml`、`.bundle.yaml`、`src/`
     源码或用户私有 Content Bundle。

2. **请求到达时的 O(活跃 Session 数) 实时判定**：

   ```ts
   function isAssetBundleExposed(
     registry: SessionRegistry,
     cid: string,
   ): boolean {
     return registry.hasActiveAssetBundleCid(cid);
   }
   ```

   其中 `hasActiveAssetBundleCid(cid)` 遍历当前内存中的 `sessions`：
   - 仅检查处于活跃状态（`status === "active" || status === "detached"`）的 Session；
   - 若任一活跃 Session 的 `assetsBundleCids` 包含规范化后的 `cid` → **放行**；
   - 否则（包括已 `finished` / `crashed` / `interrupted`
     的历史 Session，或本地 Store 里任意未声明的文档 CID / `appCid`）→
     **直接返回 `404 Not Found`**。

   _说明_：活跃 Session 数量通常在个位数至几十个，线性扫描耗时为纳秒级，却彻底消除了引用计数泄漏、异常退出忘减一、重复启动多加一等状态同步 bug。

---

#### 1.4 入口路径映射与既有 5 个 App Bundle 的无缝兼容

已实查本仓全部 5 个既有 App Bundle 的静态入口：

- `templates/mcp-app` → `resources/mcp/index.html`
- `bundles/swarm-explorer` → `resources/mcp/viewer.html`
- `bundles/system-console` → `resources/mcp/console.html`
- `bundles/open-note` / `bundles/template-viewer` / `bundles/testcase-viewer` →
  `resources/mcp/<entry>.html`

为兼容非 `index.html` 命名的入口文件以及多视图 App：

1. **视图元数据声明静态入口路径（推荐）**：
   - 在 `@ipab/mcp-apps-sdk` 的 `McpAppViewDefinition`（及 `resources/read` /
     `resources/list` 的 `_meta.ui` 扩展字段）支持可选声明 `assetEntry`（相对
     `resources/mcp` 的文件路径，如
     `"viewer.html"`、`"console.html"`、`"index.html"`）；
2. **既有 App 零改动回退推导**：
   - 若旧 App 未显式声明 `assetEntry`，Daemon 按约定自动探测 `resources/mcp`
     下的单入口文件（优先 `index.html`；若目录内仅有一个 `.html`
     文件，自动识别为该视图的静态入口，例如 `viewer.html` / `console.html`）；
   - 若探测不到对应静态入口（例如纯内存 mock
     App 或非 Bundle 测试 App），则不返回 `frameUrl`，薄壳直接走 `srcdoc`
     路径，确保既有单测与降级路径 100% 兼容。

---

#### 1.5 请求处理管线与安全防护细节

```text
GET /ui/r/:assetsBundleCid/<relPath>
  │
  ├─ 1. 方法校验：仅允许 GET / HEAD / OPTIONS，其他一律 405
  ├─ 2. Host 校验：严格匹配 127.0.0.1:<port> 或 localhost:<port>（防 DNS Rebinding）
  ├─ 3. CID 合法性 + 活跃白名单校验：
  │     解析规范化 :assetsBundleCid → registry.hasActiveAssetBundleCid(cid)
  │     不合法或不在活跃集合 → 404 Not Found
  ├─ 4. 相对路径规范化与穿越防护：
  │     逐段 decodeURIComponent（拒绝 %2f / %5c / %00 / 非法编码）
  │     空路径映射为 "index.html"；其余复用 normalizeAssetPath（禁控制字符、\、前导 /、..）
  ├─ 5. 本地不可变 Store 流式读取：
  │     store.get(assetsBundleCid, normalizedRelPath)
  │     仅允许 node.type === "file"（目录/不存在一律 404）
  │     单文件大小保护上限（默认 64 MiB）
  └─ 6. 输出 MIME + 不可变缓存 + 只读 CORS + 独立 CSP（见 Supplemental.md）
```

**MIME 白名单与响应头要点**：

- 按小写扩展名显式映射：`.html`、`text/html; charset=utf-8`；`.js`/`.mjs`、`text/javascript; charset=utf-8`；`.css`、`text/css; charset=utf-8`；`.json`/`.map`、`application/json; charset=utf-8`；`.wasm`、`application/wasm`；`.svg`、`image/svg+xml`；常见图片与字体对应标准
  `image/*` / `font/*`；其余回退 `application/octet-stream`。
- **强缓存策略**：因 `assetsBundleCid`
  内容寻址不可变，静态子资源与入口 HTML 均可安全返回
  `Cache-Control: private, max-age=31536000, immutable`（避免在多 Session 并发打开同一 App 时重复加载）。
- **防嗅探与防外泄**：`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。
- **支持跨站嵌入**：`/ui/r/:assetsBundleCid/*` **不输出**
  `X-Frame-Options: SAMEORIGIN` 与 `frame-ancestors 'self'`（否则会阻断 VS Code
  / Claude Desktop 嵌入）。

---

#### 1.6 与 MCP 协议字段的最小衔接

在 `apps/cli/src/daemon-mcp.ts` 的
`session_open`、`session_exec`、`session_view` 及 `session_ui_fetch` 的
`structuredContent` 中返回可选字段 **`frameUrl`**：

```json
{
  "sessionId": "s1",
  "viewUri": "ui://swarm-explorer/main",
  "frameUrl": "http://127.0.0.1:62439/ui/r/bafybeixxx.../viewer.html",
  "webUrl": "http://127.0.0.1:62439/ui/sessions/s1?token=...",
  "mimeType": "text/html;profile=mcp-app"
}
```

- **HTTP 主路径下零大 HTML 拷贝**：当 `session_open` / `session_view` 直接返回
  `frameUrl` 时，薄壳可直接设置 `frame.src = frameUrl`，**甚至无需先调用
  `session_ui_fetch` 搬运整份 HTML**；
- **仅在降级触发时按需拉取 `srcdoc` HTML**：若外层宿主拦截 `frameUrl`
  或握手超时，薄壳再调用 `session_ui_fetch` 拉取同一份静态 HTML 填入
  `frame.srcdoc` 完成无缝降级。
