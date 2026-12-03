# 技术规格：流式资源/下载通道 + RPC 分级上限 + `@ipab/slides-app` 负载重构（方案 C2）

## 1. 总体架构与核心决策

采用 **方案 C2（组合方案 + 流式传输通道）**，分三层彻底解决 `@ipab/slides-app`
打开/导出大 Deck 触发 64 KiB
RPC 限制的问题，并为未来图像、音视频等大块二进制资源提供通用的流式传输能力：

1. **`@ipab/web-app`（`packages/web-app`）与
   `@ipab/open-sdk`（`packages/open-sdk`）**：
   - 新增 **Opt-in 只读流式资源通道** `GET /resources/<path>`（通过
     `RunWebAppOptions.readResource`
     声明），以背压流式 HTTP 传输动态资源（图像、SVG、音视频、导出文件等），完全绕开 JSON 序列化与 64
     KiB RPC 限制。
   - 新增 **Host 辅助受控下载能力**
     `connection.download(path)`，由非沙箱顶级 Host 页面发起同源 `/resources/*`
     附件下载，彻底绕开沙箱 iframe 缺少 `allow-downloads` 的限制且零 JSON 拷贝。
   - **分离 RPC 请求与响应上限**并增强可诊断错误码：请求体默认仍严格锁定 64
     KiB；`defineWebAppMethod` 支持按方法显式 opt-in `maxResponseBytes`（默认 64
     KiB，最高封顶 8 MiB）与
     `maxResponseNodes`（默认 4096，最高封顶 65536）；超限时返回明确错误码
     `RequestTooLarge` / `ResponseTooLarge`（不再折叠为模糊的 `MethodFailed`）。
2. **`@ipab/slides-app`（`bundles/slides-app`）**：
   - **Web 渲染资源流式化**：Web 展示不再将图片/SVG 转为 base64 data URI 塞进
     `getDeckState`，而是通过 `readResource` 暴露
     `/resources/bundle/<assetPath>` 流式直出，渲染 HTML 中使用
     `/resources/bundle/<encodedPath>?rev=<revision>` 引用。
   - **`getDeckState` 彻底去重瘦身**：移除前端完全未消费的 `slides[].html` 与
     `templates`（JSON Schema / example），同时为 `getDeckState` 显式声明
     `maxResponseBytes: 2 * 1024 * 1024`（2 MiB）兜底超大纯文本/多页 Deck。
   - **轻量轮询**：新增 `getDeckRevision` RPC（仅返回
     `{ revision }`），前端每 2 秒仅轮询 `getDeckRevision`，仅在 `revision`
     变化时拉取完整 `getDeckState`。
   - **离线导出流式化**：通过 `/resources/export.html`
     在服务端按需内联全部资源生成离线自包含 HTML，配合
     `Content-Disposition: attachment` 与
     `connection.download("/resources/export.html")` 直接流式下载；同时保留
     `exportHtml` 与 `readAsset` RPC（配置
     `maxResponseBytes: 8 * 1024 * 1024`）以保持向后兼容。

---

## 2. `@ipab/web-app` 详细设计

### 2.1 `protocol.ts`：分级预算与明确错误码

- 保留默认常量：`MAX_BYTES = 64 * 1024`、`MAX_NODES = 4096`、`MAX_DEPTH = 16`。
- 新增封顶常量：`MAX_METHOD_RESPONSE_BYTES = 8 * 1024 * 1024`（8 MiB，与现有
  `renderFrontend` 上限对齐）、`MAX_METHOD_RESPONSE_NODES = 65536`。
- 新增 `JsonLimits` 接口与 `PayloadLimitError`：
  ```ts
  export interface JsonLimits {
    readonly maxBytes?: number;
    readonly maxNodes?: number;
    readonly maxDepth?: number;
  }

  export class PayloadLimitError extends Error {
    readonly kind: "bytes" | "nodes" | "depth";
    constructor(kind: "bytes" | "nodes" | "depth", message: string) { ... }
  }
  ```
- `json(value: unknown, limits?: JsonLimits): JsonValue`：
  - 未传 `limits`
    时行为与现有一致（`64 KiB / 4096 / 16`），完全兼容所有现有调用方与测试。
  - 超限时抛出 `PayloadLimitError`（仍继承 `Error`，不破坏现有 `toThrow`
    断言）。

### 2.2 `index.ts`：方法响应上限、错误码与 `/resources/*` 流式通道

1. **`defineWebAppMethod` 扩展**：
   - 增加可选字段 `maxResponseBytes?: number`、`maxResponseNodes?: number`。
   - 在定义阶段校验：`maxResponseBytes` 必须为正整数且
     `<= MAX_METHOD_RESPONSE_BYTES`；`maxResponseNodes` 必须为正整数且
     `<= MAX_METHOD_RESPONSE_NODES`。
   - `WebAppMethod` 暴露只读 `responseLimits?: JsonLimits`，`invoke()`
     对输入仍使用默认 64 KiB 限制，对输出使用 `responseLimits`。
   - `/call` 中：
     - 输入校验抛出 `PayloadLimitError` → 返回
       `errorReply(id, "RequestTooLarge")`；
     - 输出校验或 `reply()` 抛出 `PayloadLimitError` → 返回
       `errorReply(id, "ResponseTooLarge")`，并通过 `report()`
       记录方法名与超限类型；
     - 取消 → `Cancelled`；其他业务异常 → `MethodFailed`。
     - `reply(response, value, status, limits)`
       支持按该次调用的响应上限序列化（附加固定封装开销余量，例如 `+ 256`
       字节用于 `{ type: "result", id, value }` 外壳）。
2. **`readResource` 钩子与 `GET /resources/<path>` 路由**：
   ```ts
   export interface WebAppResource {
     readonly contentType: string;
     readonly body: ReadableStream<Uint8Array> | Uint8Array | string;
     readonly contentLength?: number;
     readonly cacheControl?: string;
     readonly filename?: string;
   }
   ```
   - 在 `RunWebAppOptions` 新增
     `readResource?: (path: string, options: { signal: AbortSignal }) => Promise<WebAppResource | null | undefined>`。
   - **安全校验**：
     - 仅在 `options.readResource` 提供时启用 `GET /resources/*`，否则返回 404。
     - 校验 `request.headers.host === host`；若存在 `Origin` 头，只允许 `origin`
       或 `"null"`。
     - 使用 `new URL(request.url, origin)` 分离 `pathname`（忽略 query
       string，如 `?rev=3` 缓存破坏参数）。
     - 对 `pathname.slice("/resources/".length)` 逐段 `decodeURIComponent`
       并执行严格相对路径校验：禁止空段、`.`、`..`、反斜杠
       `\`、NUL 及 ASCII 控制字符（允许常规 UTF-8 文件名，如空格与中文）。
     - 校验 `resource.contentType` 不含 CR/LF 及控制字符。
   - **响应头与安全隔离**：
     - `X-Content-Type-Options: nosniff`
     - `Referrer-Policy: no-referrer`
     - `Content-Security-Policy: default-src 'none'; sandbox`（确保直接打开 SVG/HTML 资源时脚本不可执行）
     - `Cache-Control: resource.cacheControl ?? "no-store"`
     - `Access-Control-Allow-Origin: null`
     - 若 `resource.contentLength !== undefined` 设置 `Content-Length`。
     - 若 `resource.filename`
       存在，对文件名消毒（仅保留安全 ASCII 字符，去除引号/路径分隔符/控制字符）并设置
       `Content-Disposition: attachment; filename="<sanitized>"`。
   - **流式传输与取消清理**：
     - 当 `resource.body` 为 `ReadableStream<Uint8Array>` 时，复用 `/frame/*`
       同款背压循环（`reader.read()` + `drain`）与 `AbortController`
       断连清理，支持大图片/视频低内存流式传输。
     - 当 `resource.body` 为 `Uint8Array` 或 `string` 时直接
       `response.end(body)`。
3. **`/frame/*` CSP 更新**：
   - 将 `media-src blob:` 扩展为 `media-src ${origin} blob:`，使沙箱 iframe 内的
     `<video>` / `<audio>` 也能直接消费 `/resources/*` 流式媒体；`img-src`
     已包含 `${origin} data: blob:` 无需放宽。

### 2.3 `host.ts` 与 `browser.ts`：大响应接收与受控下载

1. **`browser.ts`**：
   - `port.onmessage` 中对收到的 `result` 消息使用
     `{ maxBytes: MAX_METHOD_RESPONSE_BYTES + 1024, maxNodes: MAX_METHOD_RESPONSE_NODES + 64 }`
     校验，确保服务端显式放行的大响应在前端不会被 64 KiB 卡死；前端发出的
     `request` 仍使用默认 64 KiB 限制。
   - `WebAppConnection` 新增 `download(resourcePath: string): void`：
     - 校验 `resourcePath` 必须以 `/resources/`
       开头且不含控制字符/协议前缀，通过
       `port.postMessage({ type: "download", path: resourcePath })`
       发送给 Host。
2. **`host.ts`**：
   - `port.onmessage` 收到 `data && data.type === "download"` 时，校验
     `typeof data.path === "string" && data.path.startsWith("/resources/") && !/[\r\n\0]/.test(data.path)`，然后在**顶级 Host 页面**创建隐藏
     `<a href="${data.path}" download>` 触发浏览器原生流式下载并移除节点。
   - Host 页面本身位于 `http://127.0.0.1:<port>`
     同源、无 sandbox 限制，因此导出下载不经 JSON、不被 iframe sandbox 拦截。

### 2.4 `@ipab/open-sdk` 透传

- `packages/open-sdk/src/declarations.ts` 与 `packages/open-sdk/src/index.ts` 的
  `web` 配置 `Pick<RunWebAppOptions, ...>` 中增加 `"readResource"`，确保通过
  `defineOpenApp` / `startOpenApp` 运行的 App（包括 `slides-app`）可直接提供
  `readResource`。

---

## 3. `@ipab/slides-app` 详细设计

### 3.1 `bundles/slides-app/src/render.ts`

- 新增 `resolveDeckAssetUrls(bundle, model, revision)`：
  - 复用 `collectCandidatePaths` 扫描所有 slide data 中存在与 `bundle.files`
    匹配的资源路径；
  - 将每个资源路径映射为
    `/resources/bundle/${encodeAssetPath(normalized)}?rev=${revision}`（按 `/`
    分段 `encodeURIComponent`），**无需读取文件内容或做 base64 编码**。
- 保留 `resolveDeckAssets(...)` 供 `exportHtml`（生成离线自包含 HTML）使用。
- 扩展 `mimeTypeForPath`（在
  `model.ts`）以覆盖常见图片与音视频类型（`svg`、`png`、`jpg`/`jpeg`、`webp`、`gif`、`avif`、`mp4`、`webm`、`mp3`、`ogg`、`wav`、`pdf`
  等）。

### 3.2 `bundles/slides-app/src/web.ts`

1. **新增 `readResource(path, { signal })`**：
   - `path.startsWith("bundle/")`：
     - 提取相对路径并通过 `normalizeAssetPath` 校验，确认在
       `session.bundle.files` 中（否则返回 `null` → 404）；
     - 直接调用 `session.bundle.readFile(normalized, { signal })` 返回
       `{ contentType: mimeTypeForPath(normalized), body: stream, cacheControl: "no-store" }`，实现真正的端到端流式直出。
   - `path === "export.html"`：
     - 调用 `renderWithAssets(signal)`（内联全部资源为 data URI）与
       `buildStandaloneHtml(rendered)`；
     - 返回
       `{ contentType: "text/html; charset=utf-8", body: html, filename: slugifyFilename(rendered.title), cacheControl: "no-store" }`。
   - 其他路径返回 `null`（404）。
2. **`getDeckState` 瘦身与分级上限**：
   - 渲染时使用 `resolveDeckAssetUrls(session.bundle, model, session.revision)`
     生成 URL 形式的 `assetMap`，使 `sectionsHtml`
     不再携带任何内联 base64 图片。
   - 响应结构中：
     - `slides[]` 改为
       `{ id, template, sectionId, sectionTitle, notes? }`（移除冗余的 `html`
       字段）；
     - 移除前端未消费的 `templates` 字段。
   - 配置 `maxResponseBytes: 2 * 1024 * 1024`（2 MiB）。
3. **新增 `getDeckRevision` RPC**：
   - `request: z.null()`，`response: z.object({ revision: z.number().int().nonnegative() }).strict()`；
   - 直接返回 `{ revision: session.revision }`。
4. **保留 `exportHtml` 与 `readAsset` RPC（向后兼容）**：
   - 均显式配置 `maxResponseBytes: 8 * 1024 * 1024`（8
     MiB），避免大资源/大导出走 RPC 时撞 64 KiB。

### 3.3 `bundles/slides-app/src/frontend/main.ts`

1. **兼容更新 `parseDeckState`**：不再要求 `slides[].html` 或 `templates`。
2. **轻量轮询**：`pollOnce()` 先调用
   `connection.request("getDeckRevision", null)`；仅当
   `rev.revision !== currentRevision` 时再调用 `getDeckState`
   刷新 DOM 与 Reveal。
3. **流式导出下载**：点击 `Export HTML` 时，若
   `typeof connection.download === "function"`，直接调用
   `connection.download("/resources/export.html")` 并提示已开始导出；在无
   `download` 方法的单元测试 mock 中回退至 `exportHtml` RPC + Blob 下载。

---

## 4. 安全性、兼容性与风险控制

- **安全边界不退化**：
  - 所有 `/resources/*` 访问必须由应用显式提供 `readResource`
    并由应用自行校验白名单（`slides-app` 仅允许 `session.bundle.files`
    内已存在文件与固定 `export.html`）。
  - `/resources/*` 强制 `Content-Security-Policy: default-src 'none'; sandbox`
    与 `X-Content-Type-Options: nosniff`，防止 SVG/HTML 资源执行脚本。
  - 普通 RPC 请求体仍严格锁定 64 KiB，普通方法响应默认仍锁定 64 KiB。
- **兼容性**：
  - 仓库内所有其他使用 `@ipab/web-app`
    的 bundle 无需修改任何代码，默认行为 100% 保持不变。
  - `slides-app` 的 `readDeck`、`renderDeck`（MCP / editor
    actions）契约不受影响；Web 侧 `exportHtml`、`readAsset` RPC 保持可用。
- **发布交付**：
  - 构建并验证 `packages/web-app`、`packages/open-sdk` 与
    `bundles/slides-app`，重新打包并注册新版 `@ipab/slides-app` 到
    `shazhou-fleet`，实测打开
    `ipab://shazhou-fleet/documents/silvermoon-sharing-deck` 验证主视图、Author
    View、Overview 与 Export HTML 全部正常。
