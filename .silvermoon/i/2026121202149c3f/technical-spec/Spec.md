# 核心设计（Technical Spec）

> Idea：`2026121202149c3f`（`mcp-apps-esm-viewer`）
> 前置依赖：[requirements/Spec.md](../requirements/Spec.md)、[research-scope/Findings.md](../research-scope/Findings.md)
> 配套文档：[Supplemental.md](./Supplemental.md)（文件清单、测试与覆盖率对齐、用户验收 Demo 设计）

---

## 1. 架构总览

本设计在零端口单轨 MCP Apps 架构下，为容器型 IPAB
App 提供**视图／面板级沙箱嵌入式子视图（Nested Sandboxed `srcdoc`
View）**能力。载荷经由当前会话授权的标准 MCP
`tools/call`（`visibility: ["app"]`）按需获取，在容器 View 内部挂载受限嵌套
`<iframe sandbox="allow-scripts" srcdoc="...">`，并通过极简、显式版本、框架无关的
`postMessage` 协议完成数据下发与状态回传。

### 1.1 端到端数据与控制流

```text
+-----------------------------------------------------------------------------+
| App Process (@ipab/mcp-apps-sdk / @ipab/open-sdk) — 零端口                  |
|  - EmbeddedViewRegistry (会话级 (cid, entry, mode) 精确白名单 + revoke)      |
|  - createEmbeddedViewTool (visibility: ["app"], readOnlyHint: true)         |
|      1. Zod 严格校验 + CID 严格格式校验 + normalizeAssetPath + 防编码绕过    |
|      2. 白名单精确匹配 & !revoked                                            |
|      3. context.get(cid, entry) + readBoundedStream(maxBytes) + UTF-8 fatal |
|      4. 注入严格子视图 <meta CSP> (html 模式) 或封装受控 HTML 壳 (module 模式) |
+-----------------------------------+-----------------------------------------+
                                    | ipab.mcp IPC 通道 (单帧上限 1 MiB)
                                    v
+-----------------------------------------------------------------------------+
| IPAB Daemon (SessionRegistry)                                               |
|  - 路由 app-only tools/call；无新增 HTTP ESM 路由；不修改 declaredResources  |
+-------------------+-------------------------------------+-------------------+
                    |                                     |
                    v                                     v
   +-----------------------------------+   +----------------------------------+
   | Daemon Browser Host               |   | External MCP Agent Host          |
   | (apps/cli/daemon-browser-host.ts) |   | -> ui://ipab/session-host        |
   | hostCapabilities.embeddedViews:   |   |    (apps/cli/daemon-mcp-shell.ts)|
   |   { srcdoc: true }                |   | hostCapabilities.embeddedViews:  |
   +----------------+------------------+   |   { srcdoc: true, nestedLevel:2 }|
                    |                      |   或透传 { srcdoc: false }       |
                    |                      +----------------+-----------------+
                    +-------------------+-------------------+
                                        | JSON-RPC over postMessage (MCP Apps)
                                        v
+-----------------------------------------------------------------------------+
| Container View (<iframe sandbox="allow-scripts allow-forms">, opaque origin)|
|  - @ipab/mcp-apps-sdk/view (re-exported by @ipab/open-sdk/mcp-apps/view)    |
|  - detectEmbeddedViewSupport(client.hostCapabilities)                       |
|  - createEmbeddedViewHost({ client, container, ... })                       |
|      * 惰性加载 + 内存缓存 Map<`${cid}\0${entry}`> (永不缓存失败)             |
|      * 单调 mountSeq 防切层竞态 + 同视图热更新 (不重建 iframe)                |
|      * 每挂载随机 instanceId + event.source === iframe.contentWindow 强校验  |
+-----------------------------------+-----------------------------------------+
                                    | postMessage (protocol: "ipab.embedded-view/v1")
                                    |   Host -> Child: render
                                    |   Child -> Host: ready | resize | error
                                    v
+-----------------------------------------------------------------------------+
| Nested Embedded View                                                        |
|  <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="..."> |
|  - 独立 opaque origin (无 allow-same-origin / allow-forms / allow-popups)   |
|  - 纵深收紧 <meta http-equiv="Content-Security-Policy"> (connect-src 'none') |
|  - 支持标准 HTML / CSS / 内联 <script type="module"> (含顶层 await)          |
|  - 无法触达容器 DOM、容器 JS 全局对象或容器的 MCP RPC 通道                     |
+-----------------------------------------------------------------------------+
```

### 1.2 关键架构约束

1. **为什么走 `tools/call`（`visibility: ["app"]`）而非
   `resources/read`**：`SessionRegistry` 仅在会话初始化时通过一次
   `listResources()` 静态快照 `declaredResources`，不支持动态 Resource
   Template；而 `visibility: ["app"]` 工具对 LLM 不可见、对双宿主（Daemon
   Browser Host 与
   `daemon-mcp-shell`）开箱一致，并天然支持会话内动态增删获准 Viewer 白名单。
2. **为什么默认上限 512 KiB（硬顶 768 KiB）**：`ipab.mcp` IPC 通道在
   `@ipab/app-sdk` 与 `apps/cli` 中强制校验单帧
   `IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES = 1_048_576`（1
   MiB）。将默认字节预算定为 `512 KiB`（硬上限 `768 KiB`）且**绝不在
   `content[0].text` 与 `structuredContent.html`
   中双份复制 HTML**，可为 JSON 字符串转义与 JSON-RPC 包裹留足余量，避免触发
   `CHANNEL_PAYLOAD_INVALID`。
3. **零 CSP 放宽**：按 W3C CSP3 规范，`about:srcdoc` 继承父文档 CSP 且不受
   `frame-src 'none'` 拦截；容器 View 现有的 `script-src 'unsafe-inline'`
   已允许子视图内联 `<script type="module">`（含顶层 `await`）。因此不放宽
   `buildAppViewCsp` 或 `SESSION_HOST_CSP`，不引入 `blob:`、`unsafe-eval` 或
   `allow-same-origin`。

---

## 2. 服务端 API（`@ipab/mcp-apps-sdk`，经 `@ipab/open-sdk/mcp-apps` 重导出）

### 2.1 常量与核心类型

```ts
export const EMBEDDED_VIEW_PROTOCOL = "ipab.embedded-view/v1" as const;
export const DEFAULT_EMBEDDED_VIEW_TOOL_NAME =
  "ipab_embedded_view_load" as const;
export const DEFAULT_MAX_EMBEDDED_VIEW_BYTES = 512 * 1024; // 512 KiB
export const MAX_EMBEDDED_VIEW_BYTES_CAP = 768 * 1024; // 768 KiB

export type EmbeddedViewMode = "html" | "module";

export interface EmbeddedViewEntry {
  /** 目标 Viewer Bundle 的合法 IPFS CID（SDK 执行严格 ASCII 字母数字格式校验，`context.get` 执行权威 CID.parse） */
  readonly cid: string;
  /** Viewer Bundle 内的相对入口文件路径（如 "index.html" 或 "viewer.mjs"） */
  readonly entry: string;
  /** 渲染模式：默认按扩展名推断（.mjs/.js -> "module"，其余 -> "html"），可显式指定 */
  readonly mode?: EmbeddedViewMode;
}

export interface EmbeddedViewRegistryOptions {
  /** 可选初始获准列表 */
  readonly initialEntries?: readonly EmbeddedViewEntry[];
}

export interface EmbeddedViewRegistry {
  readonly revoked: boolean;
  /** 登记一条获准 (cid, entry, mode?)；返回规范化后的条目。已 revoke 时抛错。 */
  allow(entry: EmbeddedViewEntry): Required<EmbeddedViewEntry>;
  /** 撤销单条获准记录，返回是否实际移除了条目 */
  disallow(cid: string, entry: string): boolean;
  /** 清空当前白名单（不改变 revoked 状态，可继续 allow） */
  clear(): void;
  /** 永久撤销本会话注册表并清空条目（会话关闭时调用）；后续读取一律拒绝 */
  revoke(): void;
  /** 查询精确 (cid, entry) 是否在白名单内且未 revoke */
  has(cid: string, entry: string): boolean;
  /** 内部/调用方精确查询完整规范化条目 */
  get(cid: string, entry: string): Required<EmbeddedViewEntry> | undefined;
  /** 返回当前获准条目的只读快照 */
  list(): readonly Required<EmbeddedViewEntry>[];
}

export interface CreateEmbeddedViewToolOptions {
  readonly context: Pick<IpabAppContext, "get">;
  readonly registry: EmbeddedViewRegistry;
  readonly toolName?: string;
  /** 单文件与封装后 HTML 的字节预算上限；默认 512 KiB，必须为 [1, 768 KiB] 内的安全整数 */
  readonly maxBytes?: number;
}
```

- `createEmbeddedViewRegistry(options?)`：创建会话级白名单实例。内部以
  `${canonicalCid}\0${normalizedEntry}` 为键存储 `Required<EmbeddedViewEntry>`。
- `createEmbeddedViewTool(options)`：返回一个 `McpAppToolBinding`，固定配置：
  - `name`: `options.toolName ?? DEFAULT_EMBEDDED_VIEW_TOOL_NAME`
  - `visibility`: `["app"]`（仅 App View 可调用，不暴露给 LLM）
  - `annotations`: `{ readOnlyHint: true }`
- `@ipab/open-sdk/mcp-apps` 原样重导出
  `EMBEDDED_VIEW_PROTOCOL`、`DEFAULT_EMBEDDED_VIEW_TOOL_NAME`、`DEFAULT_MAX_EMBEDDED_VIEW_BYTES`、`MAX_EMBEDDED_VIEW_BYTES_CAP`、`createEmbeddedViewRegistry`、相关类型，并提供适配
  `OpenSession` 签名的 `createEmbeddedViewTool`（可直接放入
  `defineMcpApp({ tools: [...] })`）。

### 2.2 严格输入校验与白名单鉴权

每次工具调用按以下顺序执行，任一步失败立即返回
`{ isError: true, content: [{ type: "text", text: reason }] }`（不泄露内部堆栈或主机路径）：

1. **会话撤销检查**：若
   `registry.revoked === true`，直接拒绝（`Embedded view registry has been revoked for this session.`）。
2. **Zod 严格入参校验**：
   ```ts
   const embeddedViewLoadInputSchema = z
     .object({
       cid: z.string().min(1),
       entry: z.string().min(1),
     })
     .strict();
   ```
3. **CID 严格格式校验（零新增外部依赖）**：`@ipab/mcp-apps-sdk`
   **不引入任何新增外部依赖**（不添加 `multiformats`）。SDK 层对 `input.cid`
   执行严格格式校验：必须为非空纯 ASCII 字母数字串（`^[A-Za-z0-9]{1,256}$`，长度
   `1..256`），直接拒绝任何前后/内部空白、`/`、`\`、`%`、路径拼接与控制字符；后续进入
   `context.get(cid, entry)` 时由 IPAB 运行时（IPC / Store 层）执行权威
   `CID.parse` 校验。
4. **入口路径规范化与防编码绕过**：
   - 先检测并拒绝任何百分号编码序列（`/%[0-9a-fA-F]{2}/` 或非法 `%`），彻底阻断
     `%2e%2e`、`%2f`、`%5c`、`%00` 等编码绕过；
   - 再调用 `@ipab/mcp-apps-sdk` 既有
     `normalizeAssetPath(input.entry)`，拒绝空串、ASCII 控制字符（`[\x00-\x1f\x7f]`）、反斜线
     `\`、前导 `/`、以及 `..` 目录穿越段。
5. **白名单精确匹配**：查询
   `registry.get(canonicalCid, normalizedEntry)`；未命中则直接拒绝（`Embedded view "${canonicalCid}/${normalizedEntry}" is not authorized in this session.`）。

### 2.3 有界读取与 UTF-8 严格解码

1. 检查 `context.signal?.aborted`，已取消则立即终止。
2. 调用
   `const node = await context.get(canonicalCid, normalizedEntry, signal ? { signal } : undefined)`。
3. 校验 `node.type === "file"`；目录、符号链接或缺失节点一律拒绝。
4. 调用 `@ipab/app-sdk` 的
   `readBoundedStream(node.content, maxBytes, signal ? { signal } : undefined)`：
   - 超过 `maxBytes`、信号取消或流异常中断时直接抛错，**绝不返回截断内容**。
5. 使用 `new TextDecoder("utf-8", { fatal: true }).decode(bytes)`
   严格解码 UTF-8，非法字节序列直接报错。

### 2.4 子视图严格 CSP `<meta>` 注入

无论 `"html"` 模式还是 `"module"`
模式，交付给容器的 HTML 文档均包含统一的子视图纵深收紧 CSP `<meta>`：

```html
<meta
  http-equiv="Content-Security-Policy"
  content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"
/>
```

- **不含 `frame-ancestors`**：CSP3 规范在 `<meta>` 中忽略 `frame-ancestors`
  并输出控制台警告；外层已通过 HTTP 响应头约束嵌入边界。
- **交集收紧语义**：即便宿主容器 View 自身声明了 `connectDomains` 或
  `resourceDomains`，`srcdoc` 子文档同时受继承 CSP 与该 `<meta>`
  CSP 的交集约束，确保子视图始终无法发起任何外链网络请求。
- **`"html"` 模式注入规则**：
  1. 若存在 `<head...>` 起始标签（大小写不敏感、避开 HTML 注释），将 `<meta>`
     紧跟插入 `<head...>` 之后（使之先于任何 `<script>` / `<style>` 生效）；
  2. 否则若存在 `<html...>` 起始标签，在其后插入 `<head><meta ...></head>`；
  3. 否则若存在前导 `<!doctype ...>`，紧跟 doctype 插入 `<meta ...>`；
  4. 否则直接前置 `<meta ...>\n`。

### 2.5 `"module"` 便捷封装模式

当 `entry.mode === "module"`（或未显式指定且文件扩展名为 `.mjs` /
`.js`）时，服务端将单文件独立 ESM
Viewer 源码安全封装为受控 HTML 壳，降低轻量 Viewer 作者的样板成本，且**零 JS 语法重写**（完全兼容严格 CSP，不依赖
`blob:` 或 `unsafe-eval`）。

- **Viewer 接入契约（全局引导桥接）**：
  - 壳文档在用户 `<script type="module">` 之前注入只读冻结的
    `window.ipabEmbeddedView` 桥接对象，用户模块通过标准回调注册渲染函数：
    ```js
    window.ipabEmbeddedView.connect(
      ({ container, payload, reportHeight, reportError }) => {
        // 支持同步或 async 函数；可选返回 cleanup 函数，在下次热更新前自动调用
      },
    );
    ```
  - 完整暴露属性与方法：`protocol`、`container`（默认
    `#app`）、`connect(onRender)`、`reportHeight(height)`（别名
    `reportResize`）、`reportError(message, code?)`。
- **HTML 壳结构**：
  - 标准 `<!doctype html>` + `<meta charset="utf-8">` + 2.4 节严格
    `<meta CSP>` + 基础重置样式 + `<div id="app"></div>`；
  - 内联脚本分为前置引导桥接与用户模块主体：
    1. 前置 `<script>` 注册 `window.addEventListener("error", ...)` 与
       `window.addEventListener("unhandledrejection", ...)`，并暴露
       `window.ipabEmbeddedView`，确保用户模块在顶层 `await`
       拒绝、模块求值抛错或后续运行时异常发生时，均立即通过
       `window.parent.postMessage({ protocol: "ipab.embedded-view/v1", type: "error", message }, "*")`
       上报给宿主；调用 `window.ipabEmbeddedView.connect(...)` 时绑定
       `window.addEventListener("message")` 监听 `render`、自动挂载
       `ResizeObserver` 上报高度（`resize`），并向宿主发送 `ready`；
    2. 内联 `<script type="module">`
       原样嵌入经安全转义后的用户 ESM 源码（完整保留原生严格模式与顶层
       `await`，无需解析或改写用户 JS 语法）。
- **安全转义规则（防 `</script>` 逃逸）**：
  - 按 WHATWG HTML5 `<script>`
    数据状态规范（§13.2.5.17–19），对内联模块源码执行标准脚本嵌入转义（与 Vite /
    Rollup / SSR 序列化器一致）：
    - 大小写不敏感替换 `</script` → `<\/script`；
    - 替换 `<!--` → `<\!--`（避免进入 HTML5 script data escaped state 导致后续
      `</script>` 解析歧义）。
  - **设计说明**：该转义不会破坏 JS 字符串字面量、注释或正则，无需 `blob:` 或
    `unsafe-eval`，并完整保留 `<script type="module">` 的严格模式与顶层
    `await`。若极少数源码包含依赖原始字符序列的非常规语法，Viewer 作者可直接采用
    `"html"` 模式。
- **封装后总预算校验**：在注入 `<meta>` 或完成 `"module"` 壳封装后，再次计算
  `Buffer.byteLength(finalHtml, "utf8")`，若超过
  `MAX_EMBEDDED_VIEW_BYTES_CAP`（768 KiB）则显式拒绝，确保单帧永不超限。

### 2.6 工具返回值契约

```ts
{
  isError: false,
  content: [
    {
      type: "text",
      text: `Loaded embedded view ${canonicalCid}/${normalizedEntry} (${byteLength} bytes)`,
    },
  ],
  structuredContent: {
    protocol: EMBEDDED_VIEW_PROTOCOL, // "ipab.embedded-view/v1"
    cid: canonicalCid,
    entry: normalizedEntry,
    html: finalHtml,
    byteLength, // Buffer.byteLength(finalHtml, "utf8")
  },
}
```

> 强约束：`content` 仅包含简短文本摘要，**严禁**将 `html` 重复写入
> `content`，防止 JSON-RPC 载荷体积翻倍。

---

## 3. 浏览器端协议与宿主控制器（`@ipab/mcp-apps-sdk/view`，经 `@ipab/open-sdk/mcp-apps/view` 重导出）

浏览器侧模块必须保持**零第三方运行时依赖**（不得引入 `zod`
或 Node 内置模块），并通过可注入的 `window` / `document`
抽象支持 Node/jsdom 离线单测。

### 3.1 能力检测：`detectEmbeddedViewSupport`

```ts
export interface EmbeddedViewCapabilityInfo {
  readonly status: "supported" | "unsupported" | "unknown";
  readonly reason?: string;
  readonly nestedLevel?: number;
}

export function detectEmbeddedViewSupport(
  hostCapabilities: Readonly<Record<string, unknown>> | undefined,
): EmbeddedViewCapabilityInfo;
```

判定规则：

1. 若 `hostCapabilities?.embeddedViews === false`，或
   `isRecord(embeddedViews) && embeddedViews.srcdoc === false`：
   - 返回
     `{ status: "unsupported", reason: "Current MCP host explicitly disables nested srcdoc embedded views." }`。
2. 若 `isRecord(embeddedViews) && embeddedViews.srcdoc === true`：
   - 返回
     `{ status: "supported", ...(typeof embeddedViews.nestedLevel === "number" ? { nestedLevel: embeddedViews.nestedLevel } : {}) }`。
3. 其他情况（字段缺失或旧版/第三方宿主未声明）：
   - 返回
     `{ status: "unknown", reason: "Host did not advertise embeddedViews capability; will probe at mount time." }`。
   - **避免误报策略**：`unknown` 状态下控制器仍尝试挂载受限 `srcdoc`
     iframe，并依赖握手超时（默认
     `5000ms`）产出清晰诊断，而不提前误判兼容的第三方宿主。

### 3.2 `postMessage` 协议规范（`ipab.embedded-view/v1`）

由于子视图运行在 opaque origin 下，`postMessage` 的 `targetOrigin` 为
`"*"`；安全绑定完全由以下双重校验保证：

1. **来源窗口绑定**：宿主只接受 `event.source === activeIframe.contentWindow`
   的消息；子视图只接受 `event.source === window.parent` 的消息。
2. **实例令牌绑定**：每次新建 iframe 生成唯一 `instanceId`（优先
   `crypto.randomUUID()`，回退单调计数 + 随机串）。子视图若携带 `instanceId`
   必须与当前活动 `instanceId` 一致；宿主在 `render` 中下发
   `instanceId`，子视图回传 `resize` / `error` 时应带回该 `instanceId`。

| 方向         | `type`   | 载荷结构                                                                                                    | 语义                                                                  |
| ------------ | -------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Child → Host | `ready`  | `{ protocol: "ipab.embedded-view/v1", type: "ready", instanceId?: string }`                                 | 子视图初始化完成，可接收 `render`。                                   |
| Host → Child | `render` | `{ protocol: "ipab.embedded-view/v1", type: "render", instanceId: string, payload: unknown }`               | 下发首次或更新后的渲染数据（框架无关，支持任意结构化克隆对象）。      |
| Child → Host | `resize` | `{ protocol: "ipab.embedded-view/v1", type: "resize", height: number, instanceId?: string }`                | 上报建议内容高度（px）；宿主校验有限非负数并限幅（如 `[0, 32768]`）。 |
| Child → Host | `error`  | `{ protocol: "ipab.embedded-view/v1", type: "error", message: string, code?: string, instanceId?: string }` | 子视图上报渲染或运行时错误，触发宿主局部错误态。                      |

> 说明：由于 `srcdoc` 首次加载前子视图未知宿主生成的 `instanceId`，允许 `ready`
> 省略 `instanceId`（此时仍受 `event.source === activeIframe.contentWindow`
> 强绑定保护）；收到首次 `render` 后，子视图记住 `instanceId` 并在后续 `resize`
> / `error` 中附带。

### 3.3 宿主控制器：`createEmbeddedViewHost`

```ts
export type EmbeddedViewHostStatus =
  "idle" | "loading" | "mounting" | "ready" | "error" | "unsupported";

export interface EmbeddedViewHostState {
  readonly status: EmbeddedViewHostStatus;
  readonly cid: string | null;
  readonly entry: string | null;
  readonly cacheHit: boolean;
  readonly height: number | null;
  readonly error: string | null;
  readonly mountSeq: number;
}

export interface CreateEmbeddedViewHostOptions {
  readonly client: Pick<McpAppViewClient, "callTool"> & {
    readonly hostCapabilities?: Readonly<Record<string, unknown>>;
  };
  readonly container: EmbeddedViewContainerLike;
  readonly toolName?: string; // 默认 "ipab_embedded_view_load"
  readonly timeoutMs?: number; // 默认 5000
  readonly maxCacheEntries?: number; // 默认 32
  readonly onStateChange?: (state: EmbeddedViewHostState) => void;
  readonly onResize?: (height: number) => void;
  readonly onError?: (
    message: string,
    detail?: { readonly code?: string },
  ) => void;
  readonly window?: EmbeddedViewWindowLike;
  readonly document?: EmbeddedViewDocumentLike;
}

export interface EmbeddedViewMountParams {
  readonly cid: string;
  readonly entry: string;
  readonly payload?: unknown;
}

export interface EmbeddedViewHost {
  readonly state: EmbeddedViewHostState;
  readonly capability: EmbeddedViewCapabilityInfo;
  /** 挂载或热更新指定子视图 */
  mount(params: EmbeddedViewMountParams): Promise<void>;
  /** 仅向当前活动子视图下发新 payload（无活动视图时为空操作） */
  update(payload: unknown): void;
  /** 卸载当前 iframe、清理定时器与事件绑定（不清空缓存，不触碰会话 finish/cancel） */
  unmount(): void;
  /** 清空全部缓存或失效单条缓存 */
  clearCache(): void;
  invalidate(cid: string, entry: string): void;
  /** 彻底销毁控制器（卸载 iframe、移除全局 message 监听、清空缓存） */
  dispose(): void;
}
```

#### 核心行为契约

1. **惰性加载**：`createEmbeddedViewHost()`
   仅做能力检测与状态初始化（`status: "idle"`），不发任何 RPC、不创建 iframe。
2. **显式不支持拦截**：若 `capability.status === "unsupported"`，调用 `mount()`
   直接进入 `status: "unsupported"` 并通知 `onStateChange` /
   `onError`，不发 RPC、不挂载 iframe。
3. **热更新（Zero-Reload）**：
   - 调用 `mount({ cid, entry, payload })` 时，若 `(cid, normalizedEntry)`
     与当前活动视图一致：
     - 若当前状态为 `"ready"`：直接通过
       `postMessage({ protocol, type: "render", instanceId, payload }, "*")`
       热更新，**不重建 iframe、不重发 RPC**；
     - 若当前仍在 `"loading"` 或 `"mounting"`：仅刷新
       `pendingPayload = payload`，待收到 `ready` 后立即下发最新载荷。
   - 调用 `update(payload)` 等价于向当前活动视图发送最新 `render` 载荷。
4. **精确缓存（永不缓存失败）**：
   - 缓存键为
     `${cid}\0${normalizedEntry}`（客户端做基础规范化去重，服务端仍执行权威校验）。
   - 仅当工具返回 `isError !== true` 且
     `structuredContent.protocol === EMBEDDED_VIEW_PROTOCOL` 且
     `typeof structuredContent.html === "string"` 时写入缓存；LRU 超出
     `maxCacheEntries` 时淘汰最久未用项。
   - 任何 RPC 失败、授权拒绝、超时或子视图运行时错误均**不写入缓存**，确保重试有效且不污染其他视图。
5. **受限 iframe 创建**：
   - 创建 `<iframe>` 并设置：
     - `sandbox="allow-scripts"`（显式不含
       `allow-same-origin`、`allow-forms`、`allow-top-navigation`、`allow-popups`）
     - `referrerpolicy="no-referrer"`
     - `srcdoc = html`
   - 样式默认 `width: 100%; border: 0; display: block;`，收到 `resize`
     时同步更新高度（并触发 `onResize`）。
6. **单调 `mountSeq` 防竞态**：
   - 每次切换到新的 `(cid, entry)` 递增 `mountSeq`、生成新
     `instanceId`、立即卸载旧 iframe 并清除旧握手定时器。
   - 异步 `callTool` 返回时，若 `seq !== currentMountSeq` 或控制器已
     `disposed`，直接丢弃结果。
7. **握手超时与局部错误隔离**：
   - 挂载 iframe 后启动 `timeoutMs`（默认 `5000ms`）定时器；超时未收到 `ready`
     则销毁 iframe，进入 `status: "error"`，生成明确诊断文案（标注是否
     `capability.status === "unknown"` 或
     `nestedLevel >= 2`，提示检查宿主策略或使用 Daemon Web UI）。
   - 收到子视图 `error` 消息或 RPC 报错时，仅将当前宿主控制器置为局部
     `status: "error"`，**绝无隐式默认文本回退**，不影响容器其他 UI 与导航。
8. **生命周期无副作用**：`unmount()`、`dispose()`、错误态与外层 `onTeardown`
   均只清理本地 DOM / 监听 / 定时器，**绝不**调用 `finish`、`cancel` 或其他 Open
   Session 写工具。

### 3.4 子视图侧轻量辅助：`connectEmbeddedView`

在 `@ipab/mcp-apps-sdk/view`（并经 `@ipab/open-sdk/mcp-apps/view`
重导出）提供纯浏览器极简辅助函数，方便手写或打包 HTML 子视图的作者对接协议：

```ts
export interface ConnectEmbeddedViewOptions {
  readonly onRender: (payload: unknown) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
  /** 是否自动使用 ResizeObserver 上报 documentElement 高度（默认 true） */
  readonly autoResize?: boolean;
  readonly window?: EmbeddedViewChildWindowLike;
  readonly document?: EmbeddedViewChildDocumentLike;
}

export interface EmbeddedViewClient {
  reportHeight(height: number): void;
  reportError(message: string, code?: string): void;
  dispose(): void;
}

export function connectEmbeddedView(
  options: ConnectEmbeddedViewOptions,
): EmbeddedViewClient;
```

- 自动校验 `event.source === window.parent` 与
  `data.protocol === EMBEDDED_VIEW_PROTOCOL`。
- 收到 `render` 时记录 `instanceId` 并串行化/最新优先调用
  `onRender(payload)`；若 `onRender` 抛错或返回 rejected Promise，自动调用
  `reportError`。
- 监听 `window` 的 `error` 与 `unhandledrejection` 事件并自动上报 `error`。
- 初始化完毕后立即向 `window.parent` 发送
  `{ protocol: EMBEDDED_VIEW_PROTOCOL, type: "ready" }`。

---

## 4. CLI 宿主变更（`apps/cli`）

### 4.1 `apps/cli/src/daemon-browser-host.ts`

- 在 `ui/initialize` 响应的 `hostCapabilities` 中新增显式能力声明：
  ```ts
  hostCapabilities: {
    serverTools: {},
    serverResources: {},
    updateModelContext: {},
    sizeChanged: {},
    embeddedViews: { srcdoc: true },
  }
  ```
- **不放宽任何 CSP 规则**：`buildAppViewCsp` 保持
  `default-src 'none'`、`connect-src 'none'`、`frame-src 'none'`、`script-src 'unsafe-inline'`，不增加
  `blob:`、`unsafe-eval` 或 `allow-same-origin`。

### 4.2 `apps/cli/src/daemon-mcp-shell.ts`

- 在 `computeInnerHostCapabilities()`（TypeScript 控制器）与
  `computeInnerCaps()`（内联 HTML 壳脚本）中同步增加 `embeddedViews` 透传逻辑：
  - 若外层宿主显式声明 `outerHostCapabilities.embeddedViews === false`，或
    `isRecord(outerHostCapabilities.embeddedViews) && outerHostCapabilities.embeddedViews.srcdoc === false`：
    - 向内层 App 透传 `embeddedViews: { srcdoc: false }`（**绝不伪造支持**）。
  - 否则（外层未禁止）：
    - 向内层 App 声明
      `embeddedViews: { srcdoc: true, nestedLevel: 2 }`（标明处于
      `ui://ipab/session-host`
      二层嵌套环境，便于前端在握手超时时给出精准诊断）。
- `SESSION_HOST_CSP` 保持全空域严格配置不变。

---

## 5. Craft 迁移映射（`@ipab/web-app-sdk` → `@ipab/mcp-apps-sdk` / `@ipab/open-sdk`）

下表给出 `bundles/craft-app` 从旧 Web App 架构迁移至零端口 MCP
Apps 嵌入式子视图的精确对照（本 Idea 不直接修改 `ipab-incubator`
代码，作为消费方迁移蓝本）：

| 维度                       | 迁移前（`@ipab/web-app-sdk` 旧方案）                                                      | 迁移后（`@ipab/mcp-apps-sdk` / `@ipab/open-sdk` 新方案）                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **进程与网络模型**         | `craft-server.ts` 启动本地回环 HTTP 服务，暴露 `/resources/viewer/<cid>/<entry>` 路由。   | 零端口单轨 `ipab.mcp` 通道；使用 `runMcpApp` + `createEmbeddedViewRegistry` + `createEmbeddedViewTool`，无任何 HTTP 监听。                                                                                                                              |
| **Viewer 白名单授权**      | 路由层解析蓝图 DAG 并按请求放行静态文件。                                                 | 会话启动及蓝图/楼层变更时，将各楼层 DAG 硬链的 `(viewerCid, entry, mode)` 登记到 `registry.allow(...)`；会话结束调用 `registry.revoke()`。                                                                                                              |
| **Viewer 交付与体积控制**  | 浏览器通过 `import("/resources/viewer/...")` 拉取裸 ESM。                                 | 容器 View 通过 `createEmbeddedViewHost` 惰性调用 `ipab_embedded_view_load`（`visibility: ["app"]`），受 512 KiB 默认预算与 `readBoundedStream` 保护。                                                                                                   |
| **Viewer 契约与框架耦合**  | `createViewer({ React })` 同 realm 注入宿主 React 实例，受宿主 React 版本强绑定。         | 框架无关沙箱子视图：支持自包含 HTML（配合 `connectEmbeddedView`）或独立 ESM（`mode: "module"`，调用 `window.ipabEmbeddedView.connect(({ container, payload, reportHeight, reportError }) => ...)`），原生支持 `<script type="module">` 与顶层 `await`。 |
| **容器数据传递与模式切换** | 直接调用 React 组件 props 重渲染（`bundle`、`entryText`、`filesText`、`mode`、`level`）。 | 通过 `host.mount({ cid, entry, payload })` 首次下发；同楼层切换 `content` / `sample` 时调用 `host.update(nextPayload)` 或同 `(cid, entry)` 再次 `mount`，经 `postMessage` 热更新不重建 iframe。                                                         |
| **缓存与防竞态**           | 手写动态 `import()` 缓存与组件卸载判断。                                                  | 内置按 `${cid}\0${entry}` 内存缓存（不缓存失败）与单调 `mountSeq` + `instanceId` 防过期覆盖。                                                                                                                                                           |
| **隔离与故障边界**         | 同 realm 执行，样式/全局状态易污染，异常可能波及容器。                                    | 独立 opaque `<iframe sandbox="allow-scripts">` + 纵深 `<meta CSP>`；加载失败、超时或子视图抛错仅影响预览区局部错误态（无隐式默认文本回退），导航与其余楼层保持可用。                                                                                    |
| **跨宿主兼容与诊断**       | 仅限本地浏览器，无法在外部 MCP Agent Host 运行。                                          | 同一套 `ui://` View 同时运行于 Daemon Browser Host 与 `ui://ipab/session-host`；通过 `detectEmbeddedViewSupport` + 握手超时提供清晰诊断。                                                                                                               |
