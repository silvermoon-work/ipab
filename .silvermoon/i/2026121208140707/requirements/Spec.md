# 需求规格：MCP Apps 薄壳嵌入 Daemon HTTP 只读静态资源宿主

## 问题背景

基于对 MCP Apps 协议规范（SEP-1865 `2026-01-26`）及主流宿主（VS Code、Claude
Desktop、IPAB 本地浏览器宿主）的专项源码与能力边界调研，当前 IPAB 通过
`ui://ipab/session-host`（`apps/cli/src/daemon-mcp-shell.ts`）以纯 `srcdoc`
方式承载子 App 视图的架构暴露出两项根本性限制：

1. **外层空 CSP 锁死内层子 App 前端可扩展能力**：
   - `ui://ipab/session-host`
     自身声明全空 CSP（`connectDomains`/`resourceDomains`/`frameDomains`/`baseUriDomains`
     均为空）；
   - `<iframe srcdoc="...">` 加载的文档会继承外层宿主最严 CSP（例如 VS
     Code 不允许 `blob:`/`data:` 动态 `import()`、缺少 `worker-src` 导致 Blob
     Web
     Worker 被拦截；严格规范宿主还拦截 WebAssembly），且子 App 自身声明的 CSP 无法穿透外层壳生效；
   - 结果导致文档内高密度自定义内容块、按需分包 ESM、动态插件模块、Web
     Worker 及大资产无法按现代 Web 应用方式在嵌入式视图中运行，只能被迫将全部代码与资源静态内联进单一 HTML 字符串。
2. **缺少多文件与大静态资源的标准 HTTP 承载通道**：
   - MCP Apps 协议 MVP 仅规定单个 `ui://`
     资源返回自包含 HTML5 文档，不提供相对路径资源解析；
   - 当前 `session_ui_fetch` 将整个 HTML 通过 JSON-RPC 塞入
     `srcdoc`，大体积静态资产（前端分包 JS、CSS、WASM、字体、图片、高密度块渲染器）传输与解析开销高，且无法利用浏览器原生相对路径与按需模块加载。

## 核心思路与架构边界

本 Idea 确立 **“Daemon
HTTP 仅提供基于 CID 的只读静态资源 + 全量业务 API 坚持走 MCP
Tools + 薄壳双模自动降级”** 的核心架构边界：

1. **HTTP 服务严格只提供只读静态资源，不提供任何业务 API 或动态 HTML**：
   - 薄壳（`ui://ipab/session-host`）仅由 Daemon 的 MCP `resources/read`
     接口提供；
   - Daemon HTTP 托管端点对内层 App iframe
     **仅提供只读静态前端资源服务**（入口静态 HTML、分包 JS/ESM、CSS、WASM、Worker 脚本、图片/字体），**不提供动态 HTML 渲染，也不暴露任何业务 RPC 或写操作端点**；
   - **所有业务 API 访问、动态数据读写与宿主交互（`tools/call`、`resources/read`、`ui/update-model-context`、`ui/message`、`ui/open-link`、`ui/notifications/size-changed`
     等）100% 坚持走 MCP Tools / JSON-RPC over `postMessage`**；
   - 无论内层 App 运行在
     **CLI 浏览器伪 Host**（`daemon-browser-host.ts`）、**外部 MCP
     Host 薄壳 HTTP 模式**，还是 **受限宿主 `srcdoc`
     降级模式**，内层 App 业务代码保持完全单轨一致；实时状态通知继续由外层按各自通道桥接（薄壳经
     `session_ui_wait` MCP Tool，浏览器伪 Host 经 SSE
     `/events`），对内层 App 透明。
2. **以 Assets Bundle CID 直接作为静态资源路由，按活跃 Session 列表动态放行**：
   - 不额外发明 `viewToken` 令牌表，也不依赖跨站 Cookie；
   - 每个 Session 在启动/就绪时声明自己对应的前端只读 **Assets Bundle
     CID**（即 App Bundle 下 `resources/mcp` 子树的 UnixFS CID，物理上不含
     `app.cjs` / 源码 / 用户私有文档）；
   - 当静态资源请求通过该 CID 路由到达 Daemon 时，Daemon 仅需检查目标 CID 是否存在于**当前任一活跃 Session（`active`
     / `detached`）声明的 Assets Bundle 列表中**：在则只读放行，不在直接返回
     `404`（逻辑上等价于随 Session 启停自动挂载/卸载，实现上直接由活跃 Session 集合实时派生，零额外状态维护）。
3. **薄壳嵌入 Daemon HTTP iframe，获得独立文档 CSP**：
   - `ui://ipab/session-host` 演进为极简通信薄壳，声明允许本地回环嵌入的
     `frameDomains`，在本地桌面 Host（如 VS Code Desktop、Claude
     Desktop）中优先通过
     `<iframe src="http://127.0.0.1:<port>/ui/r/<assetsBundleCid>/<entryPath>">`
     加载由 Daemon 托管的只读静态 HTML 视图；
   - 独立 HTTP 文档执行的是 **Daemon HTTP 响应头下发的
     `Content-Security-Policy`**，不再继承外层 Host 的 `srcdoc`
     限制；同时内层 iframe 继续保持 `sandbox="allow-scripts allow-forms"`（不加
     `allow-same-origin`），从源头上锁死同源存储访问与 CLI 浏览器伪 Host 沙箱逃逸风险。
4. **双模无感降级，保留纯协议兼容底线**：
   - 在云端 Web Host、远程环境或拦截本地回环 `frameDomains`
     的宿主中，薄壳检测到 HTTP iframe 不可达或握手超时后，**自动无感降级回现有
     `srcdoc` 承载路径**（仍使用同一份静态入口 HTML，并保留 `webUrl`
     外部打开兜底）。
5. **保持既有 App 向上兼容**：
   - 现有
     `open-note`、`swarm-explorer`、`system-console`、`template-viewer`、`testcase-viewer`
     均已从 `resources/mcp/<entry>.html`
     读取纯静态 HTML，无需改写即可平滑接入同一套 Assets Bundle
     CID 静态托管机制。

## 目标与预期结果

### 目标一：薄壳（`ui://ipab/session-host`）双模承载与无缝降级

1. 薄壳根据 `session_open` / `session_ui_fetch`
   返回的会话视图入口信息，在支持本地回环的宿主中优先以
   `<iframe src="http://127.0.0.1:<port>/ui/r/<assetsBundleCid>/<entryPath>">`
   加载 Daemon 托管的静态视图；
2. 处理 Daemon 动态端口与外层宿主缓存 `ui://`
   资源元数据（`frameDomains`）之间的协同问题，确保 Daemon 重启或换端口后视图仍可正常加载；
3. 当外层宿主阻断 HTTP
   iframe（CSP 拦截、混合内容、私有网络访问限制或握手超时）时，薄壳自动切换回现有
   `srcdoc` 渲染流程并保持 `webUrl` 降级提示可用；
4. 完整透传外层宿主的 MCP
   Tools 调用（`tools/call`、`resources/read`）与 UI 协议（`host-context-changed`、`size-changed`、`update-model-context`、`ui/message`、`ui/open-link`、`resource-teardown`），保持内层不加
   `allow-same-origin`。

### 目标二：基于 Assets Bundle CID 的 Daemon HTTP 只读静态资源托管

1. 设计清晰、安全的 **Assets Bundle
   CID 静态资源 HTTP 路由**（`/ui/r/:assetsBundleCid/<relPath>`），直接从不可变 UnixFS
   Store 流式提供入口静态 HTML 与相对路径子资源（JS/ESM、CSS、WASM、Worker、图片、字体等），输出准确的
   `Content-Type`、只读 CORS 头、强缓存头与独立 `Content-Security-Policy`；
2. 每个活跃 Session 在启动/就绪时声明自己的
   `assetsBundleCids`，静态路由实时以当前活跃 Session 集合为放行边界（在集合内放行，否则
   `404`），绝不暴露任意本地 Store CID、App 后端脚本/源码或用户私有 Content
   Bundle；
3. 在 `daemon-browser-host.ts`（CLI 浏览器伪 Host）与
   `daemon-mcp-shell.ts`（薄壳嵌入模式）之间复用同一套 `/ui/r/:assetsBundleCid/`
   静态资源路由，跨 Session 天然共享浏览器缓存。

## 范围与非目标

### 本次包含

- `ui://ipab/session-host` 薄壳的双模加载策略（HTTP 静态 iframe 主路径 +
  `srcdoc` 降级路径）与 `postMessage` 桥接协议；
- IPAB Daemon 本地回环 HTTP 只读静态资源 CID 路由设计、活跃 Session
  `assetsBundleCids` 声明与放行检查、独立 CSP / CORS / 缓存策略；
- CLI 浏览器伪 Host（`daemon-browser-host.ts`）内层 iframe 复用同一套 CID 静态资源路由的对齐方案；
- 面向主流桌面宿主（重点验证 VS Code
  Desktop 与本地浏览器宿主）的兼容边界实测与自动化测试覆盖。

### 明确非目标

- **不在静态资源托管路径上提供任何业务 API / RPC
  / 写操作或动态 HTML 渲染**：所有业务访问严格坚持走 MCP Tools（`postMessage`
  JSON-RPC）；
- **不将 Daemon HTTP 变为开放本地 IPFS
  Gateway**：仅放行当前活跃 Session 声明的前端
  `assetsBundleCid`，绝不暴露任意 Store CID；
- **不将 Daemon HTTP 暴露到公网或局域网**：服务仍严格限定在 `127.0.0.1`
  本地回环；
- **不移除 `srcdoc` 兜底路径**：云端/远程/禁止回环 `frameDomains` 的宿主仍依靠
  `srcdoc` 保持可用；
- **不破坏既有单 HTML MCP App 兼容性，不修改 Layer 0 `@ipab/app-sdk`
  通道 ABI**。

## 验收标准

1. **架构边界严格成立**：Daemon 新增的 `/ui/r/:assetsBundleCid/` 路由仅提供
   `GET`/`HEAD`/`OPTIONS`
   只读静态资源，不渲染动态 HTML、不暴露任何业务 API 或写端点；内层所有
   `tools/call` 与 `resources/read` 仍 100% 经 `postMessage` 走 MCP Tools；
2. **活跃 Session 声明式放行成立**：当 Session 活跃时，其声明的
   `assetsBundleCid`
   下静态入口与相对路径子资源可正常读取；当所有声明该 CID 的 Session 退出或进入终态后，再访问该 CID 路由返回
   `404`；未声明的任意 Store CID（含用户文档 CID、`appCid` 根）一律返回 `404`；
3. **主流桌面宿主实测通过**：在 VS Code Desktop 与本地浏览器宿主中打开
   `ui://ipab/session-host`，薄壳成功加载 Daemon HTTP 静态 iframe，并完成
   `ui/initialize`、`tools/call`、`resources/read`、`ui/update-model-context`、`ui/notifications/size-changed`
   与 `ui/notifications/host-context-changed` 闭环；
4. **多文件静态资源与现代前端能力可用**：在 HTTP
   iframe 主路径下，App 视图可通过相对路径加载同 Assets
   Bundle 内的多文件 ESM 模块与静态资源，且在 Daemon 下发的独立 CSP 下支持按需模块加载与可控的 Worker
   / WASM 能力，同时跨 Session 共享 `immutable` 缓存；
5. **无 Cookie 跨站隔离成立**：在禁用第三方 Cookie 且内层 iframe 保持
   `sandbox="allow-scripts allow-forms"`（无
   `allow-same-origin`）的条件下，入口 HTML 与相对路径子资源均可正常加载，且内层无法越权访问浏览器伪 Host 控制面或跨 Session 数据；
6. **受限宿主自动降级成立**：当 HTTP
   iframe 被外层 CSP 拦截或加载超时时，薄壳在限定超时内自动降级至 `srcdoc`
   路径并正常渲染，既有单 HTML App 不白屏、不卡死；
7. **既有回归零破坏**：`apps/cli` 与相关 SDK 既有单测、集成测试及 `pnpm check`
   全部通过。
