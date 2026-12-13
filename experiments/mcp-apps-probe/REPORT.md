# MCP Apps 前端可扩展能力边界调研报告

> 调研日期：2026-12-12  
> 调研范围：MCP Apps 协议规范（SEP-1865 `2026-01-26` 及后续演进）、VS Code /
> Claude Desktop / `ext-apps` 参考宿主源码，以及 IPAB 现有
> `daemon-mcp-shell.ts`、`daemon-browser-host.ts` 与 `@ipab/mcp-apps-sdk` 实现。

---

## 1. 协议规范层面（`io.modelcontextprotocol/ui` / `2026-01-26`）

### 1.1 核心资源与元数据模型

MCP Apps（SEP-1865，Stable `2026-01-26`）通过扩展标识
`io.modelcontextprotocol/ui` 协商能力，当前 MVP 仅规定单一内容类型
`text/html;profile=mcp-app`，以预声明的 `ui://`
资源承载完整 HTML5 文档，并通过工具的 `_meta.ui.resourceUri` 与
`_meta.ui.visibility`（`["model", "app"]` 子集）建立绑定。

在 `resources/read` 响应的 `contents[0]._meta.ui` 中，规范定义了 4 类元数据：

| 字段                  | 规范定义                                                                             | 映射的浏览器/宿主机制                                         |
| --------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `csp.connectDomains`  | `string[]`，允许 `fetch`/XHR/WebSocket 的源                                          | `connect-src`                                                 |
| `csp.resourceDomains` | `string[]`，允许脚本/样式/图片/字体/媒体的源（支持通配子域 `https://*.example.com`） | `script-src`、`style-src`、`img-src`、`font-src`、`media-src` |
| `csp.frameDomains`    | `string[]`，允许嵌套 iframe 的源；缺省为 `'none'`                                    | `frame-src`                                                   |
| `csp.baseUriDomains`  | `string[]`，允许的 `<base>` URI；缺省为 `'self'`                                     | `base-uri`                                                    |
| `permissions`         | `{ camera?, microphone?, geolocation?, clipboardWrite? }`                            | iframe `allow` 属性（Permission Policy）；宿主可忽略          |
| `domain`              | 可选稳定沙箱域名（格式由宿主定义，如 `{sha256_32}.claudemcpcontent.com`）            | 稳定 Origin（OAuth / CORS / API Key 白名单）                  |
| `prefersBorder`       | `boolean`，是否请求宿主绘制外框与背景                                                | 宿主容器样式                                                  |

### 1.2 规范安全基线与明确空白

当服务端省略 `ui.csp` 时，规范要求宿主强制施加默认限制性 CSP：

```http
default-src 'none';
script-src 'self' 'unsafe-inline';
style-src 'self' 'unsafe-inline';
img-src 'self' data:;
media-src 'self' data:;
connect-src 'none';
frame-src 'none';
object-src 'none';
base-uri 'self';
```

**规范当前明确不支持或存在空白的能力**：

1. **无多资源相对路径协议**：规范要求单个 `ui://`
   资源返回自包含 HTML5 文档；没有将 `ui://app/a.js`
   映射为 HTTP 相对路径的机制（静态分包需打包内联或托管在声明的
   `resourceDomains` 上）。
2. **未声明 `blob:` / `data:` 脚本源**：规范默认 `script-src` 仅含
   `'self' 'unsafe-inline'`，不包含 `blob:` 或 `data:`；动态 `import(blobUrl)`
   与 `import(dataUrl)` 在严格遵循规范的宿主中会被拦截。
3. **缺少 `worker-src` 与 `workerDomains`**：规范未包含 `worker-src`
   指令（社区提案 `modelcontextprotocol/ext-apps#566` 正在讨论
   `workerDomains`），浏览器会回退到 `script-src`，导致 Blob Web
   Worker 在未显式配置 `worker-src` 的宿主中被阻断。
4. **缺少 `'wasm-unsafe-eval'`**：规范默认 `script-src` 既无 `'unsafe-eval'`
   也无 `'wasm-unsafe-eval'`（见
   `modelcontextprotocol/ext-apps#605`），导致标准 WebAssembly 编译/实例化在严格宿主中失败。
5. **无 `sandbox` 自定义策略**：规范将自定义 `sandbox`
   策略、View-to-View 通信、状态持久化列为 Future
   Considerations，MVP 中宿主固定控制
   `sandbox`（Web 宿主推荐双层 iframe 代理：外层代理
   `allow-scripts allow-same-origin`，内层视宿主策略决定是否给
   `allow-same-origin`）。

---

## 2. 主流宿主实际实现对比（源码实证）

| 维度                        | 官方规范默认 (`2026-01-26`)              | `ext-apps` 参考宿主 (`basic-host/serve.ts` + `sandbox.ts`)               | VS Code (`chatMcpAppModel.ts`)                                                                                                                                                              | Claude Desktop / `claude.ai`                                                      | IPAB 浏览器宿主 (`daemon-browser-host.ts`)                                                            | IPAB 统一壳 (`ui://ipab/session-host`, `daemon-mcp-shell.ts`)                                                    |
| --------------------------- | ---------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **宿主承载方式**            | Web 宿主双层 iframe；原生宿主单层 iframe | 双层 iframe（8080 Host ↔ 8081 Sandbox Proxy，`document.write` 注入内层） | Electron `IOverlayWebview`（`allowScripts: true`, `allowForms: true`, `disableServiceWorker: true`），注入 `postMessageRehoist`                                                             | 独立域沙箱 iframe（`*.claudemcpcontent.com`）                                     | 单层 `<iframe sandbox="allow-scripts allow-forms" src="/ui/sessions/:id/view">`                       | 作为外层宿主中的一个 MCP App 运行，内部再嵌 `<iframe sandbox="allow-scripts allow-forms" srcdoc>`                |
| **CSP 施加方式**            | 建议 HTTP Header                         | HTTP Header（不可篡改）                                                  | **`<meta http-equiv="Content-Security-Policy">`** 注入 `<head>`                                                                                                                             | HTTP Header                                                                       | HTTP Header（`buildAppViewCsp`）                                                                      | 壳本身声明全空 CSP；内层 `srcdoc` **继承外层宿主 CSP**                                                           |
| **`script-src`**            | `'self' 'unsafe-inline' <rd>`            | `'self' 'unsafe-inline' 'unsafe-eval' blob: data: <rd>`                  | `'self' 'unsafe-inline' 'unsafe-eval' <rd>`                                                                                                                                                 | `'self' 'unsafe-inline' <rd>`（实测拦截未声明 CDN / esm.sh）                      | **`'unsafe-inline' <rd>`**（无 `'self'`、无 `'unsafe-eval'`、无 `blob:`/`data:`）                     | 继承外层宿主                                                                                                     |
| **`worker-src`**            | 未设（回退 `script-src`）                | `'self' blob: <rd>`                                                      | **缺失**（回退 `script-src` → 拦截 Blob Worker，见 `microsoft/vscode#331633`）                                                                                                              | 通常回退 `script-src`                                                             | **缺失**（回退 `script-src` → 拦截 Blob Worker）                                                      | 继承外层宿主                                                                                                     |
| **`frame-src`**             | `<fd>` 或 `'none'`                       | `<fd>` 或 `'none'`                                                       | `<fd>` 或 `'none'`                                                                                                                                                                          | `<fd>` 或 `'none'`                                                                | `<fd>` 或 `'none'`                                                                                    | 壳声明 `frameDomains: []` → 外层设 `frame-src 'none'`                                                            |
| **`base-uri`**              | `<bd>` 或 `'self'`                       | `<bd>` 或 `'none'`                                                       | `<bd>` 或 `'self'`                                                                                                                                                                          | `<bd>` 或 `'self'`                                                                | `<bd>` 或 `'none'`                                                                                    | 继承外层宿主                                                                                                     |
| **`img-src`**               | `'self' data: <rd>`                      | `'self' data: blob: <rd>`                                                | `'self' data: <rd>`                                                                                                                                                                         | `'self' data: <rd>`                                                               | `data: blob: <rd>`                                                                                    | 继承外层宿主                                                                                                     |
| **WASM 可行性**             | 默认 **BLOCKED**（`ext-apps#605`）       | **PASS**（因含 `'unsafe-eval'`）                                         | **PASS**（因含 `'unsafe-eval'`）                                                                                                                                                            | 默认 **BLOCKED**                                                                  | **BLOCKED**（无 `'unsafe-eval'` / `'wasm-unsafe-eval'`）                                              | 取决于外层宿主                                                                                                   |
| **`hostCapabilities` 实况** | 可选子集                                 | `serverTools`, `serverResources`, `logging` 等                           | `openLinks`, `message`, `serverTools`, `serverResources`, `logging`, `sandbox`, `updateModelContext`, `downloadFile`（并支持 `sampling/createMessage` 与 `displayMode: inline/fullscreen`） | `openLinks`, `serverTools`, `serverResources`, `updateModelContext`, `message` 等 | `serverTools`, `serverResources`, `updateModelContext`, `sizeChanged`（不支持 `openLinks`/`message`） | 透传外层允许的 `message`/`updateModelContext`/`openLinks`/`sizeChanged` + 自提供 `serverTools`/`serverResources` |

---

## 3. 实验 A–E 机制分析与已知关键陷阱

### 实验 A：单 HTML 内联 `<script type="module">` + Top-Level `await` + Shadow DOM / Web Components

- **跨宿主结论**：**最稳健、可移植性最高（全宿主 PASS）**。
- **细节与注意点**：
  - 所有宿主均在 `script-src` 中放行 `'unsafe-inline'`，因此内联 `<script>` 与
    `<script type="module">` 在所有主流宿主都能运行。
  - **Top-level `await`（A1）**：现代 Chromium（VS Code
    Electron、Chrome/Edge）完全支持，但 Anthropic 官方 `iframe-sandbox.md`
    提示部分旧版 iframe 上下文可能对 TLA 报错，生产代码建议将入口逻辑包在
    `(async () => { ... })()` 中，仅用探针 A1 观测宿主支持度。
  - **Shadow DOM / Web Components（A2 / A3）**：纯浏览器 DOM 能力，不受 CSP 或
    `sandbox` 限制，且宿主通过 `:root` 注入的 `--color-*` / `--font-*`
    CSS 变量可天然穿透 Shadow DOM 边界。对于文档内数十至上百个自定义内容块，单次
    `renderHtml` 打包内联 + Web
    Components 的挂载开销通常在个位数到十余毫秒级，体验远优于为每个内容块创建 iframe。

### 实验 B：动态 `import()` via `blob:` / `data:` URL（及 `new Function`）

- **跨宿主结论**：**高度依赖宿主 CSP，不可作为通用跨宿主基线（生产高危）**。
- **原因拆解**：
  - `basic-host` 显式放行了
    `script-src ... blob: data:`，但这是参考实现为了兼容 Three.js /
    CesiumJS 等示例而做的放宽，**并非规范默认**。
  - **VS Code**（`chatMcpAppModel.ts`）的 `script-src` 为
    `'self' 'unsafe-inline' 'unsafe-eval' <resourceDomains>`——**没有 `blob:`
    也没有 `data:`**，因此 `B1 (blob:)` 和 `B2 (data:)`
    在 Strict 模式下会被拦截，而 `B3 (new Function)` 会 PASS！
  - **IPAB Browser Host**（`daemon-browser-host.ts`）的 `script-src` 仅为
    `'unsafe-inline' <resourceDomains>`——**B1、B2、B3 全部 BLOCKED**。
  - **重要发现**：在 VS Code 中，由于 `cleanDomains`
    仅做 HTML 字符转义而未过滤 scheme，理论上在 `resourceDomains` 写 `"blob:"`
    可能临时绕过，但 `ext-apps` 规范与严格宿主（包括可能校验 `https://`
    origin 的宿主）不保证接受 scheme-only 条目，**绝不应依赖该技巧作为跨宿主架构前提**。

### 实验 C：嵌套 `<iframe sandbox="allow-scripts" srcdoc="...">`（1 层 / 2 层）与 `postMessage`

- **这是验证 IPAB
  `ui://ipab/session-host`（`daemon-mcp-shell.ts`）能否在外部 Host 畅通运行的核心实验**。
- **两个极易踩坑的关键机制**：
  1. **`frame-src 'none'` 与 `about:srcdoc`**：规范与所有宿主在 `frameDomains`
     为空时都会输出 `frame-src 'none'`。在 W3C CSP3 /
     Chromium 中，`<iframe srcdoc="...">` 的 URL 是
     `about:srcdoc`（继承父文档 CSP），历史上在部分浏览器版本中不受
     `frame-src 'none'` 拦截，但在严格校验 `frame-src`
     的环境或安全策略更新中存在被拦截风险——**必须用探针 C1/C2 在目标 VS Code /
     Claude Desktop 版本上实测确认**。
  2. **VS Code `postMessageRehoist` 与 `allow-same-origin`
     的隐蔽陷阱（探针 C3）**：
     查看 `microsoft/vscode` `chatMcpAppModel.ts` 的 `postMessageRehoist` 源码：
     ```js
     if (event.origin === document.location.origin && event.source !== window) {
       event = setMessageSource(event, window.parent);
     }
     ```
     - 当内层 `srcdoc` iframe 使用 `sandbox="allow-scripts allow-forms"`（**不含
       `allow-same-origin`**，正是 IPAB `daemon-mcp-shell.ts`
       当前做法）时，内层 origin 为 `"null"`，不等于
       `document.location.origin`，因此 `event.source` 保持为
       `innerFrame.contentWindow`，**消息分发完全正常**！
     - **但一旦给内层 iframe 加上 `allow-same-origin`**，其 `event.origin`
       将等于外层 `vscode-webview://...`，VS Code 的 `postMessageRehoist`
       会把来自内层 iframe 的消息的 `event.source` **错误改写为
       `window.parent`**，导致 `event.source === innerFrame.contentWindow`
       判断失效！探针 C3 专门用于实测复现这一现象。

### 实验 D：相对路径 / 本地回环 / `resourceDomains` & `connectDomains` 边界

- **相对路径（D1）**：在 `sandbox="allow-scripts allow-forms"`（无
  `allow-same-origin`，如 IPAB Browser
  Host）中，`window.origin === "null"`，`fetch('./...')` 必然失败；在 VS Code 的
  `vscode-webview://` origin 中也无对应本地文件路由。因此 **MCP
  App 不应依赖相对路径加载资源**。
- **回环与 `connectDomains` / `resourceDomains`（D2 / D4）**：
  - 在 Strict 视图（空 CSP）下，D2 (`fetch`) 与 D4 (`import`) 均应被 CSP 拦截；
  - 在 Relaxed 视图（声明 `http://127.0.0.1:<port>`）下，若宿主忠实透传
    `connectDomains` / `resourceDomains` 且允许
    `http://127.0.0.1`，D2/D4 将转为 PASS；部分云端/严格宿主（如 `claude.ai`
    Web 版）则会因混合内容（HTTPS 页面请求 HTTP 回环）或白名单策略继续拦截。

### 实验 E：Web Worker / Canvas & WebGL / WASM / 大载荷 `tools/call`

- **Blob Web Worker（E1）**：在 VS Code（`microsoft/vscode#331633`）和 IPAB
  `daemon-browser-host.ts` 中均因缺少 `worker-src 'self' blob:` 而
  **BLOCKED**；在 `basic-host` 中 **PASS**。
- **Canvas 2D / WebGL（E2）**：纯客户端渲染 API，除无头/禁用 GPU 环境外普遍
  **PASS**，适合高密度可视化与自定义绘制块。
- **WebAssembly（E3）**：在 VS Code 和 `basic-host` 中因存在 `'unsafe-eval'` 而
  **PASS**，但在严格遵循规范的宿主与 IPAB `daemon-browser-host.ts` 中因缺少
  `'wasm-unsafe-eval'` 而 **BLOCKED**（`modelcontextprotocol/ext-apps#605`）。
- **大载荷 `tools/call`（E4）**：IPAB `daemon-browser-host.ts` 默认允许最大 **16
  MiB** 单次 RPC body（`DEFAULT_BROWSER_HOST_MAX_RPC_BODY_BYTES`），而
  `@ipab/mcp-apps-sdk` 单资产读取默认上限为 **2
  MiB**（`MAX_MCP_APP_ASSET_BYTES`）；在外部宿主（VS Code stdio / Electron IPC /
  Claude
  Desktop）中，100KB–1MB 通常可达数十 MB/s，但超过数 MB 时可能触发 JSON 序列化卡顿或宿主消息上限，建议大二进制/大数据分片或按需分页读取。

---

## 4. IPAB 前端扩展场景可行路线矩阵

| 场景                                                                             | 候选技术路线                                                                                                                                                         | 跨宿主可移植性                                                                    | 性能与体验                                                    | 关键约束与风险                                                                                                                                                                           | 推荐结论                                                                                            |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **1. 视图 / 面板级嵌入**（如 `ui://ipab/session-host` 承载任意 App View）        | **路线 1A**：外层壳 + 内层 `<iframe sandbox="allow-scripts allow-forms" srcdoc>`（现有 `daemon-mcp-shell.ts` 方案）                                                  | **中高**（需用探针 C1/C2 在目标宿主版本确认 `frame-src 'none'` 对 `srcdoc` 放行） | 隔离性最强，独立文档生命周期                                  | ① 严禁加 `allow-same-origin`（触发 VS Code `postMessageRehoist` 冲突）；② 内层继承外层最严 CSP（壳的 CSP 为空，导致子 App 声明的 `connectDomains`/`resourceDomains` 无法穿透到外层宿主） | **主推方案（保持现有架构）**，同时保留 `webUrl` 降级通道应对外层需要放宽 CSP 或阻断 `srcdoc` 的场景 |
| **2. 文档内高密度自定义内容块**（如 Open Note 内嵌图表、公式、交互卡片、数据表） | **路线 2A**：`renderHtml` 构建期/组装期一次性内联所有 Block Renderer + **Web Components + Shadow DOM**                                                               | **极高（全宿主 PASS）**                                                           | **极佳**（50 块 <15ms，共享内存与滚动，原生继承宿主主题变量） | 所有块渲染器需在构建期或服务端组装 `renderHtml` 时静态合入单 HTML；不能在浏览器端靠 `blob:` 临时拉第三方未知脚本                                                                         | **强烈推荐（首选架构）**                                                                            |
| **2. 文档内高密度自定义内容块**                                                  | **路线 2B**：每个内容块一个 `<iframe srcdoc>`                                                                                                                        | **中**                                                                            | **差**（10+ iframe 内存/重排/高度同步与滚动冒泡成本极高）     | 滚动穿透体验差、嵌套高度抖动                                                                                                                                                             | **不推荐**用于高密度小块，仅用于重量级/不可信第三方独立嵌入                                         |
| **3. 动态插件脚本 / 运行时按需加载模块**                                         | **路线 3A**：浏览器端 `resources/read` 取 JS 字符串 → `import(blobUrl)` 或 `import(dataUrl)`                                                                         | **低（VS Code / IPAB Browser Host / 严格规范宿主均 BLOCKED）**                    | 中                                                            | 被 `script-src` 拦截；无法跨宿主可靠运行                                                                                                                                                 | **否决（不可作为通用方案）**                                                                        |
| **3. 动态插件脚本 / 运行时按需加载模块**                                         | **路线 3B**：**服务端（App Process）组装期静态内联**（在 `renderHtml` 中根据文档实际用到的 Block Type 按需拼接对应已打包的 ESM/IIFE 块，通过 `<script>` 一次性吐出） | **极高（全宿主 PASS）**                                                           | **极佳**（零运行时二次加载延迟，按需裁剪体积）                | 新增动态插件块后若需热加载，需触发视图重载或提前声明在渲染器清单中                                                                                                                       | **强烈推荐（替代浏览器端动态 `import()` 的唯一全宿主通解）**                                        |
| **3. 动态插件脚本 / 运行时按需加载模块**                                         | **路线 3C**：声明 `resourceDomains` 托管于外部 HTTPS CDN 或本地回环                                                                                                  | **中低**                                                                          | 中                                                            | 违反离线/P2P/IPFS 内容寻址原则；云端宿主拦截本地回环；外部宿主会向用户弹外域安全警告                                                                                                     | **仅作可选补充，不作为 IPAB 核心底座**                                                              |

---

## 5. 对 IPAB 自身宿主实现的演进建议

基于本次源码对比，若 IPAB 希望自研的 `daemon-browser-host.ts`
与生态前沿保持一致，同时不削弱安全边界，建议按优先级考虑以下微调（本次调研不直接修改主线代码）：

1. **为 `daemon-browser-host.ts` 增加 `worker-src 'self' blob:` 与
   `'wasm-unsafe-eval'`**：
   - `'wasm-unsafe-eval'`（而非
     `'unsafe-eval'`）仅放行 WebAssembly 编译，**不允许 `eval()` 或
     `new Function()`**，安全面可控且可解锁 Rust/WASM、SQLite-WASM、DuckDB-WASM 等高密度客户端计算能力（对齐
     `modelcontextprotocol/ext-apps#605`）。
   - `worker-src blob:`（注意在 `sandbox="allow-scripts allow-forms"` 缺
     `allow-same-origin` 时 `'self'` 匹配不到 opaque origin，需实测
     `blob:`）可解锁后台计算与地图/大表格解析 Worker（对齐
     `microsoft/vscode#331633`）。
2. **明确 `ui://ipab/session-host` 壳与子 App 的 CSP 边界**：
   - 因为外层宿主对 `ui://ipab/session-host` 施加空 CSP，内层 `srcdoc`
     无法突破外层 CSP；因此所有运行在 `session-host` 内的 IPAB MCP
     App 应严格遵循 **“零外网依赖 + `renderHtml` 服务端按需组装内联 + Shadow
     DOM/Web Components”** 的开发范式；需要外域或本地大能力时通过 `tools/call` /
     `resources/read` 走 App 后端进程代理。
3. **坚持内层 `srcdoc` iframe 不加 `allow-same-origin`**：
   - 既保证了最强的同源隔离，又天然规避了 VS Code `postMessageRehoist` 改写
     `event.source` 的兼容性陷阱。
