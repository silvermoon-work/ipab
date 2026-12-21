# Session-Scoped Static Content Proxy (`ipab.static` & `/ui/s/`)

本文档定义 IPAB Daemon 面向所有 MCP / Open
App 的通用**会话级静态资源登记与流式暴露机制**（Session-Scoped Static Resource
Registration），支持大图、音视频 HTTP
`Range`（`206 Partial Content`）流式拖拽以及沙箱 HTML 整站隔离加载（如
`@ipab/web-app`、Markdown 大图、Slides 音视频等）。

## 1. 设计定位：登记制，非提权

- App 后端进程本身已具备通过 `context.get`
  读取 Store 内容的能力；向 Daemon 发起静态资源登记**不需要**额外 capability 审批或弹窗确认。
- 登记的作用是：
  1. **最小暴露面**：显式声明需要通过本地 HTTP 暴露的特定 CID（单文件、目录或子路径
     `subpath`）；
  2. **统一安全出口**：由 Daemon 统一执行只读流式读取、HTTP
     `Range`、MIME 白名单、控制文件过滤、回环 `Host` 校验与严格 CSP；
  3. **生命周期强绑定**：所有 token、mount 与视图 `viewGrant` 强绑定当前
     `sessionId`/`runId`，通道关闭或会话结束时立即回收（后续请求立刻 `404`）。
- 与 `session.embed` 权限完全解耦：不授予子会话嵌入能力，也不放宽离线视图对非空
  `frameDomains` / `resourceDomains` 等 CSP 声明的拒绝策略。

## 2. 内核通道协议（`ipab.static`）

App 后端通过标准 ABI v1 `context.openChannel("ipab.static", { metadata })`
打开专用只读内核通道：

- **`metadata`（可选）**：
  ```ts
  {
    modes?: ("assets" | "document")[]; // 默认 ["assets"]
  }
  ```
  - 建议在 App 启动阶段（视图加载前）打开通道并声明所需档位，使 `/ui/r/`
    视图加载时一次性获得精确前缀的 CSP grant；后续在 tool
    call 中动态增删 mount 无需刷新 iframe。
  - 若未声明 `"document"`，后续注册 `mode: "document"` 将返回
    `STATIC_MODE_NOT_ENABLED`。

通道内使用标准 JSON-RPC 2.0：

### `static.register`

登记一个只读静态资源挂载：

```ts
// Request params
{
  cid: string;                        // 必填：合法 UnixFS 文件或目录 CID
  mode?: "assets" | "document";       // 默认 "assets"
  subpath?: string;                   // 可选：目录 CID 下的安全相对子路径（单文件 CID 传 subpath 会报错）
  entry?: string;                     // mode === "document" 时必填：安全相对 .html/.htm 文件路径
  fileName?: string;                  // 可选：单文件 CID 下的展示文件名（用于 MIME 推断与 entryUrl）
  excludeControlFiles?: boolean;      // 默认 true：若根存在 .bundle.yaml，自动排除 .bundle.yaml 与 manifest.type
  excludeManifestEntry?: boolean;     // 默认 false：可选同时排除 .bundle.yaml 中的 manifest.entry
  excludePaths?: readonly string[];   // 可选：额外排除的安全相对路径/前缀（上限 32 条）
}

// Response result
{
  mountId: string;                    // 32 位 hex 随机 ID
  mode: "assets" | "document";
  targetKind: "file" | "directory";
  cid: string;                        // 规范化 CIDv1
  subpath?: string;
  entry?: string;
  fileName?: string;
  baseUrl: string;                    // http://127.0.0.1:<port>/ui/s/<48-hex-token>/<a|d>/<mountId>/
  entryUrl?: string;                  // document 档返回完整入口 URL；单文件带 fileName 时返回完整文件 URL
}
```

- **防 GC 保留**：登记校验通过后，Daemon 通过当前 run 的 `Ownership` 保留该
  `cid`，防止会话存活期间被并发 `store gc` 回收。
- **配额限制**：单会话默认最多 `32` 个并发 mount，全局软上限 `512` 个（超限返回
  `STATIC_MOUNT_LIMIT_EXCEEDED`）。
- **关于 `excludeManifestEntry`**：对于 `@ipab/web-app`
  这类以 YAML/JSON 描述器作为 `.bundle.yaml`
  `entry`、同时提供独立 HTML 入口的应用，建议在 `document` 档显式传入
  `excludeManifestEntry: true` 以隔离描述器文件。`document` 档的 `entry`
  不可命中控制文件或 `excludePaths`。

### `static.unregister`

主动注销单个挂载（立刻 `404`）：

```ts
// Request params: { mountId: string }
// Response result: { removed: boolean }
```

### `static.list`

列出当前会话活跃挂载：

```ts
// Request params: {}
// Response result: { mounts: StaticContentMountInfo[] }
```

## 3. HTTP 路由、双档安全模型与 `/ui/r/` 视图 CSP 联动

### 3.1 路由形态

- **`assets`
  档**：`/ui/s/<48-hex-sessionToken>/a/<32-hex-mountId>/<relPath>`（单文件 CID 支持
  `/ui/s/<sessionToken>/a/<mountId>` 或 `/<fileName>`）
- **`document` 档**：`/ui/s/<48-hex-sessionToken>/d/<32-hex-mountId>/<relPath>`

### 3.2 两档安全响应头

| 响应头                        | `assets` 档（纯静态媒体/文件）                              | `document` 档（沙箱 HTML 整站）                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Content-Security-Policy`     | `default-src 'none'; sandbox`                               | `sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' <mountOriginPrefix>; style-src 'unsafe-inline' <mountOriginPrefix>; img-src data: blob: <mountOriginPrefix>; media-src data: blob: <mountOriginPrefix>; font-src data: <mountOriginPrefix>; connect-src <mountOriginPrefix>; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'` |
| `Access-Control-Allow-Origin` | `*`                                                         | `null`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Cache-Control`               | `private, no-store`                                         | `private, no-store`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Referrer-Policy`             | `no-referrer`                                               | `no-referrer`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `X-Content-Type-Options`      | `nosniff`                                                   | `nosniff`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Permissions-Policy`          | 全禁（camera/microphone/geolocation/payment/usb/clipboard） | 全禁                                                                                                                                                                                                                                                                                                                                                                                                                            |

> `document` 档 `sandbox` **绝不包含
> `allow-same-origin`**，确保作者页面处于 opaque origin。

### 3.3 与 `/ui/r/` 视图 `viewGrant` 的联动

- 裸 `/ui/r/<cid>/...`（不带
  `?viewGrant=`，含所有 JS/CSS/WASM/图片等子资源）**100% 保持原样**（`Cache-Control: private, max-age=31536000, immutable`、`frame-src 'none'`、`img-src`
  不含 `/ui/preview/`）；非法、空值、重复、过期、跨路径或已吊销的
  `?viewGrant=` 统一返回 `404` + `no-store` +
  `frame-src 'none'`，不降级为裸页面。
- `?viewGrant=<key>`
  承载三项**彼此独立、互不提权**的视图权限位（读文件前后均实时校验）：
  1. `allowEmbedFrames`（普通活跃会话默认具备受限嵌入能力）：HTML 入口携带绑定
     `sessionId`、`runId`、`viewUri` 与 `path` 的 `?viewGrant=<key>`，返回
     `Cache-Control: private, no-cache`，仅将 `frame-src` 放行至当前端口的回环
     `/ui/r/`，不包含 `/ui/s/` 或 `/ui/preview/`。
  2. `allowPreviewImages`（仅授予经 `console.cid` / `IPAB_CONSOLE_CID` 精确 CID
     锚定且持有活跃 `daemon.observe` Console Grant 的顶层会话视图；普通 App
     与嵌入子 App 均不授予、不继承）：仅在 `img-src` 追加精确端口的
     `/ui/preview/thumbnail/` 与 `/ui/preview/snapshot/`
     前缀（`127.0.0.1:<port>`
     仅放行 `127.0.0.1`，`localhost:<port>` 同时放行 `localhost` 与
     `127.0.0.1`），不放宽 `connect-src`、`frame-src` 等其他指令；无 static
     前缀时返回 `Cache-Control: private, no-cache`。页面允许加载与服务端
     `PreviewThumbnailRegistry` 按 scope 登记（未登记 CID 返回
     `403`）是两道独立校验。
  3. `ipab.static` 静态通道（与 `allowEmbedFrames`、`allowPreviewImages`
     独立）：启用后自动刷新
     `?viewGrant=<key>`，缓存策略优先升级为 `Cache-Control: private, no-store`：
     - `assets` 档：仅在 `img-src` / `media-src` / `font-src` / `connect-src`
       中追加本会话 `/ui/s/<token>/a/` 前缀，不额外放行 `/ui/s/` 的
       `frame-src`，也不附送 `/ui/preview/`。
     - `document` 档：仅在 `frame-src` 中精确追加本会话 `/ui/s/<token>/d/`
       前缀（与 `allowEmbedFrames` 的 `/ui/r/` 放行彼此独立、互不提权）。
     - 当请求 `Host` 为 `localhost:<port>` 时，CSP 同时覆盖
       `http://localhost:<port>/ui/s/...` 与
       `http://127.0.0.1:<port>/ui/s/...`。
- **两类撤销与缓存范围**：
  - 视图 `viewGrant` 撤销：会话结束／清理、静态通道开关、`console.cid` 有效规范
    CID 变更（即时移除含 `allowPreviewImages` 的 key，防止 `A→B→A`
    复活）、inline HTML 变更或 TTL 过期均使旧 key 立刻失效（后续受保护导航
    `404` + `no-store`）；但不追溯改写已加载文档，也不替代图片 scope 生命周期。
  - 预览图片 scope 撤销：会话／run 结束时回收对应 scope 引用，仅当某规范内容
    CID 没有任何活跃 scope 登记时，直接请求 `/ui/preview/*` 才返回
    `403`（不影响仍由其他 scope 持有的同 CID 或浏览器已缓存的 `immutable`
    图片）。
  - 缓存范围：裸资源 `private, max-age=31536000, immutable`；`allowEmbedFrames`
    或仅 `allowPreviewImages` 的授权 HTML 为 `private, no-cache`；存在任意有效
    `ipab.static` 前缀时优先 `private, no-store`。升级前浏览器已缓存的裸
    `immutable` 页面需新网络响应才能观察新 CSP。

## 4. 零拷贝流式读取与 HTTP `Range` 语义

- 直接按需调用 `IpfsStore.read(path, { signal })`，利用其原生的
  `entry.size`（DAG 元数据）与 256 KiB 窗口化
  `entry.content({ offset, length, signal })`
  流式输出，不将大文件全量加载到内存。
- `HEAD` 请求仅读取元数据并返回响应头（零数据块读取）。
- HTTP `Range` 行为（遵循 RFC 9110 §14.1.2）：
  - 无 `Range`：`200 OK` + `Accept-Ranges: bytes` + `Content-Length`。
  - 合法单区间（`bytes=start-end`、`bytes=start-`、`bytes=-suffix`）：`206 Partial Content` +
    `Content-Range: bytes <start>-<end>/<total>`。
  - 多区间（如 `bytes=0-10, 20-30`）：按 RFC 9110 忽略 `Range` 并返回 `200 OK`
    完整流。
  - 0 字节文件：无 `Range` 返回 `200 OK` + `Content-Length: 0`；带单区间 `Range`
    返回 `416 Range Not Satisfiable` + `Content-Range: bytes */0`。
  - 非法或越界单区间：`416 Range Not Satisfiable` +
    `Content-Range: bytes */<total>`。
- MIME 白名单：`assets` 档允许图片/音视频/字体/PDF/JSON/TXT/CSV/WASM，显式排除
  `.html`/`.htm`/`.js`/`.mjs`/`.css`（返回 `415`）；`document` 档额外允许
  `.html`/`.htm`/`.js`/`.mjs`/`.css`/`.map`/`.xml`/`.webmanifest`。
