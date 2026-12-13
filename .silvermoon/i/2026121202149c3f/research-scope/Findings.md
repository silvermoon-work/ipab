# 调研结果（Findings）

本文档记录 `2026121202149c3f`（`mcp-apps-esm-viewer`）针对 [Spec.md](./Spec.md)
中 Q1–Q5 的代码库实证与设计分析，为进入 `technical-spec` 提供准确依据。

---

## Q1. Daemon 浏览器宿主与 `daemon-mcp-shell` 下的嵌套 `srcdoc` iframe 与 CSP

### 代码库实证

1. **Daemon 浏览器宿主（`apps/cli/src/daemon-browser-host.ts`）**：
   - 外层宿主页面（`GET /ui/sessions/:sessionId`，第 715–718 行）下发 CSP：`default-src 'none'; script-src 'nonce-…'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`。
   - 外层宿主渲染容器 iframe（第 465 行）：`<iframe id="app-frame" sandbox="allow-scripts allow-forms" src="/ui/sessions/:id/view?uri=…&viewToken=…"></iframe>`。由于不含
     `allow-same-origin`，容器 View 运行在 opaque origin 下。
   - 容器 View 响应（`GET /ui/sessions/:sessionId/view`，第 805–812 行）下发
     `x-frame-options: SAMEORIGIN` 与
     `buildAppViewCsp(fetched.meta)`（第 61–90 行）：
     - `default-src 'none'`
     - `script-src 'unsafe-inline'`（加可选 `resourceDomains`）
     - `style-src 'unsafe-inline'`（加可选 `resourceDomains`）
     - `img-src data: blob:`、`font-src data:`、`media-src data: blob:`
     - `connect-src 'none'`、`frame-src 'none'`、`base-uri 'none'`、`form-action 'none'`、`frame-ancestors 'self'`
2. **外部 MCP Agent Host 壳层（`apps/cli/src/daemon-mcp-shell.ts` 与
   `apps/cli/src/daemon-mcp.ts`）**：
   - `ui://ipab/session-host` 声明严格全空域的
     `SESSION_HOST_CSP`（`daemon-mcp-shell.ts` 第 13–18 行，`daemon-mcp.ts`
     第 1399 行），且其自身 HTML（`daemon-mcp-shell.ts` 第 1141、1255 行）已使用
     `<iframe id="ipab-app-frame" sandbox="allow-scripts allow-forms">` 并通过
     `frame.srcdoc = html` 挂载内层 App View。

### 关键结论

- **嵌套 `<iframe sandbox="allow-scripts" srcdoc="...">` 与现有严格 CSP 兼容**：
  - 按 W3C CSP Level 3 规范，`about:srcdoc`
    属于继承父文档 CSP 的内联文档导航，不受 `frame-src 'none'`
    拦截（`daemon-mcp-shell.ts` 在 `SESSION_HOST_CSP` 全空域下用
    `frame.srcdoc = html` 挂载内层 App 即为现成先例）；因此**无需**在
    `buildAppViewCsp` 或 `SESSION_HOST_CSP` 中放开 `frame-src`、新增 `blob:` 或
    `unsafe-eval`。
  - 容器 View 的 `script-src 'unsafe-inline'` 已允许子视图 `srcdoc` 内的内联
    `<script type="module">`（含严格模式与顶层 `await`），无需 `blob:`
    或远程脚本。
  - 嵌套 `<iframe sandbox="allow-scripts">` 继承并进一步收紧父 iframe 的
    `sandbox="allow-scripts allow-forms"`（移除 `allow-forms`，不添加
    `allow-same-origin`、`allow-top-navigation`），子视图与容器各自拥有独立 opaque
    origin，无法互相触达 DOM、JS 全局对象或容器与宿主之间的 MCP RPC 通道。
- **在 `srcdoc` 内注入 `<meta http-equiv="Content-Security-Policy">`
  做纵深收紧**：
  - `srcdoc` 默认继承容器 View 的 CSP；若某个容器 View 自身声明了
    `connectDomains` 或 `resourceDomains`，直接继承会把这些域带给子视图。
  - 服务端封装/交付子视图 HTML 时，应在 `<head>` 顶部注入严格
    `<meta http-equiv="Content-Security-Policy">`（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`，注意**不包含**
    `frame-ancestors`，因 CSP3 规范忽略 `<meta>` 中的 `frame-ancestors`
    并会触发控制台告警），实现与容器 CSP 的交集收紧，确保子视图始终无法发起任何外链请求。

---

## Q2. 宿主能力协商（`hostCapabilities`）与受限外部宿主诊断

### 代码库实证

1. **Daemon 浏览器宿主（`apps/cli/src/daemon-browser-host.ts`
   第 585–590 行）**：
   - 响应 `ui/initialize` 时返回固定 `hostCapabilities`：
     `{ serverTools: {}, serverResources: {}, updateModelContext: {}, sizeChanged: {} }`。
2. **`daemon-mcp-shell.ts`（第 255–271 行 `computeInnerHostCapabilities`
   与第 1168–1177 行 `computeInnerCaps`）**：
   - 响应内层 App 的 `ui/initialize` 时，构造
     `{ serverTools: {}, serverResources: {} }`，并按外层
     `outerHostCapabilities` 白名单透传
     `["message", "updateModelContext", "openLinks", "sizeChanged"]`。
3. **`@ipab/mcp-apps-sdk/view`（`packages/mcp-apps-sdk/src/view.ts`
   第 119、177、294–296、476–478 行）**：
   - `connectMcpAppView` 已将 `ui/initialize` 返回的 `hostCapabilities`
     完整暴露为
     `client.hostCapabilities`（`Readonly<Record<string, unknown>>`），`@ipab/open-sdk/mcp-apps/view`
     直接原样透出。

### 关键结论

- **显式能力字段与分层诊断（避免误报）**：
  - 在 `daemon-browser-host.ts` 的 `hostCapabilities` 中显式声明
    `embeddedViews: { srcdoc: true }`（表示宿主确认支持容器内的受限嵌套 `srcdoc`
    子视图）。
  - 在 `daemon-mcp-shell.ts` 中，外层是第三方 MCP Agent Host（经
    `ui://ipab/session-host` 已占一层 `srcdoc`，子视图为二层嵌套
    `srcdoc`）。`daemon-mcp-shell` 无法静态保证任意第三方宿主都允许二层
    `srcdoc`，因此可声明 `embeddedViews: { srcdoc: "best-effort" }`（或仅在
    `ipab-browser-host` 声明 `{ srcdoc: true }`，在 `ipab-session-host` 声明
    `{ srcdoc: true, nestedLevel: 2 }`），由前端宿主组件结合**静态能力检查 + 运行时握手超时/错误检测**进行双层诊断：
    - 若 `hostCapabilities.embeddedViews` 显式为
      `false`（明确禁止）：直接呈现清晰的宿主不支持提示，不尝试挂载。
    - 若在旧版宿主或第三方宿主中缺失该字段（`undefined`）：仍尝试挂载受限
      `srcdoc`
      iframe（避免对兼容标准 HTML 的新/外部宿主产生误报）；若在规定超时内未收到子视图握手
      `ready` 或触发 iframe
      `error`，则给出明确、可读的诊断信息（包含宿主名、是否处于多层嵌套
      `ipab-session-host`、建议通过 Daemon Web
      UI 打开或检查宿主 CSP/sandbox 策略），绝不静默空白或降级为不安全执行。

---

## Q3. 服务端内容寻址 Viewer 授权、依赖边界与标准 MCP 交付通路

### 代码库实证

1. **依赖边界与 `context.get(viewerCid, entryPath)` 能力**：
   - `packages/mcp-apps-sdk/package.json`（第 42–46 行）仅依赖
     `@ipab/app-sdk`、`@modelcontextprotocol/sdk`、`zod`，**不依赖
     `@ipab/bundle`**。
   - `packages/app-sdk/src/types.ts`（第 44–48 行）定义
     `IpabAppContext.get(target: string, path?: string, options?) => Promise<VfsNode>`；在
     `apps/cli/src/ipc.ts`（第 285–378 行）中，`operation === "get"`
     原生支持任意合法 CID（`CID.parse(data.target)`）+ 规范化相对路径，直接从本地
     `IpfsStore` 读取文件流并返回 `VfsNode`（`file` / `directory`）。
   - `packages/mcp-apps-sdk/src/assets.ts`（第 7–77 行）已有严格的
     `normalizeAssetPath`（拒绝空串、控制字符、反斜线、绝对路径 `/`、`..`）与
     `readBoundedStream`（来自 `@ipab/app-sdk`，支持 `maxBytes` 与 `AbortSignal`
     取消流），只是 `createAppAssetReader` 目前写死了 `context.appCid`。
   - **因此 `@ipab/mcp-apps-sdk` 无需新增 `@ipab/bundle` 依赖**，直接基于
     `IpabAppContext.get(authorizedCid, normalizedEntry)` + `readBoundedStream`
     即可通用读取任意获准 Viewer CID 的入口文件。
2. **交付通路对比：`tools/call`（`visibility: ["app"]`）vs
   `resources/read`（关键发现！）**：
   - 在
     `apps/cli/src/daemon-session-registry.ts`（第 2878–2906 行与第 3945–3968 行）中，`session.declaredResources`
     **仅在会话初始连接时通过一次 `listResources()` 静态收集**，不支持 MCP
     Resource Templates，且 `readSessionResource` 会对未出现在
     `session.declaredResources` 中的任意 URI 直接抛出 `RESOURCE_NOT_FOUND`！
   - 相比之下，`tools/call`（配合 `visibility: ["app"]`，对 LLM 隐藏、仅对 App
     View 可见）：
     - 在 Daemon 浏览器宿主（`daemon-browser-host.ts`
       第 926–949 行，`caller: "app"`）与外部 MCP Agent
       Host 壳层（`daemon-mcp-shell.ts` 第 760–785 行
       `session_ui_call`）下**开箱即用、双宿主完全一致**；
     - 支持**动态白名单授权**（例如 Craft 在会话运行中切换蓝图或更新内容后动态增删获准的
       `(cid, entry)`，无需重启会话或改动 `declaredResources`）；
     - 天然支持 Zod 强类型入参校验（`{ cid, entry }`）与结构化返回（`structuredContent`）。
3. **传输帧预算的关键制约（必须严守！）**：
   - 虽然
     `MAX_MCP_APP_ASSET_BYTES = 2 MiB`（`packages/mcp-apps-sdk/src/types.ts:11`）、`MAX_MCP_BODY_BYTES = 16 MiB`（`apps/cli/src/daemon-mcp.ts:31`）、`DEFAULT_BROWSER_HOST_MAX_RPC_BODY_BYTES = 16 MiB`（`apps/cli/src/daemon-browser-host.ts:16`），
   - 但 App 进程与 Daemon 之间的 `ipab.mcp` IPC 通道在
     `packages/app-sdk/src/types.ts:2`、`packages/app-sdk/src/protocol.ts`、`apps/cli/src/ipc.ts`、`apps/cli/src/context.ts`
     中强制校验单帧上限 **`IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES = 1_048_576`（1
     MiB）**（按 UTF-8 JSON 字节长度计）。
   - 若将大段 HTML 同时放进 `content[0].text` 与
     `structuredContent.html`，体积会翻倍并极易触发 `CHANNEL_PAYLOAD_INVALID`！
   - **设计约束**：
     - 默认单子视图载荷字节上限应设为
       **`MAX_EMBEDDED_VIEW_BYTES = 512 * 1024`（512 KiB）**（远低于 1
       MiB 帧上限，为 JSON 转义与 JSON-RPC 包装留足安全余量，且可配置但不允许超过安全上界）；
     - 工具返回时 **绝不双份复制 HTML**：仅在 `structuredContent` 中返回
       `{ cid, entry, html, format, byteLength, protocolVersion }`，`content[0].text`
       仅放简短摘要；
     - 支持两类获准入口：
       - `.html` / `.htm`：自包含 HTML 文档，注入严格
         `<meta http-equiv="Content-Security-Policy">`（若未自带更严策略）；
       - `.mjs` /
         `.js`（便捷辅助）：由 SDK 安全封装为受控 HTML 壳（将模块源码以安全转义内联
         `<script type="module">`
         注入，并提供统一的子视图 SDK 桥接辅助，降低简单 Viewer 编写成本）。
     - 路径校验除复用 `normalizeAssetPath` 外，还需明确拒绝百分号编码绕过（如
       `%2e%2e`、`%2f`、`%5c`）以及校验 CID 合法性与白名单精确匹配（`(normalizedCid, normalizedEntry)`），并在会话关闭时撤销授权表（调用方/会话级闭包自动失效）。

---

## Q4. 前端嵌入式子视图宿主、`postMessage` 协议、缓存、防竞态与错误隔离

### 代码库实证

- `packages/mcp-apps-sdk/src/view.ts` 提供纯浏览器零依赖的
  `connectMcpAppView`，`packages/mcp-apps-sdk/package.json` 导出
  `./view`；`packages/open-sdk/src/mcp-apps/view.ts` 原样重导出 `./view` 并增加
  `subscribeOpenSessionUpdates`。
- 现有 `view.ts`
  已遵循“面向抽象窗口接口（`McpAppWindowLike`）编写、可在 Node/jsdom 中纯单测”的良好模式。

### 关键设计要点

1. **极简、显式版本、框架无关的 `postMessage` 协议**（命名空间前缀如
   `ipab.embedded-view/v1`）：
   - 每条消息携带
     `{ channel: "ipab.embedded-view/v1", instanceId: string, type: string, ... }`，其中
     `instanceId` 为每次挂载生成的随机令牌，同时严格校验
     `event.source === iframe.contentWindow && data.instanceId === currentInstanceId`，彻底防止旧 iframe 延迟消息或同页无关消息串扰。
   - 协议消息集（最小闭环）：
     - 子视图 → 容器：`ready`（握手就绪）、`resize`（`{ height: number }`，限幅非负有限数）、`error`（`{ message: string, code?: string, detail?: string }`）；
     - 容器 → 子视图：`render`（`{ seq: number, data: unknown, context?: { theme?: string, mode?: string } }`，首次握手完成后下发，后续数据/主题变化直接热更新，无需重建 iframe）。
   - 同时提供轻量内联子视图辅助脚本/类型（或 `createEmbeddedViewBridge()`
     帮助函数），让子视图作者只需写
     `onRender((data, ctx) => ...)`、`reportHeight()`、`reportError()`
     即可，也兼容零依赖手写 `window.addEventListener("message", ...)`。
2. **惰性加载、精确缓存与防竞态**：
   - **惰性加载**：控制器实例化时不发任何 RPC；仅当调用
     `mount({ cid, entry, data })` 时才按需请求。
   - **精确缓存**：按复合键 `${cid}\0${normalizedEntry}`
     缓存成功加载的 HTML 载荷（仅内存 Map，随容器实例生命周期销毁；可配置
     `maxEntries` 与手动 `invalidate` /
     `clearCache`）。失败结果**不写入缓存**，确保重试可用且不污染其他身份。
   - **快速切层防竞态**：维护单调递增 `mountSeq`（切层/切 Viewer）与
     `renderSeq`（同 Viewer 下切换 `content`/`sample` 数据）：
     - 若仅 `data` 变化且 `(cid, entry)` 相同且当前 iframe 已
       `ready`：直接发送新 `render` 消息热更新，不重建 iframe；
     - 若 `(cid, entry)` 变化：递增 `mountSeq`、立即清理旧超时定时器与旧
       `instanceId` 绑定；异步加载返回时若 `mountSeq`
       已过期直接丢弃结果，绝不覆盖当前预览区。
3. **错误隔离与无副作用生命周期**：
   - 加载失败（未授权 CID、路径非法、超限、断流）、握手超时（默认如
     `10_000ms`）或子视图主动上报 `error` 时，通过 `onStateChange` 进入局部
     `error`
     状态并清理 iframe，不抛出未捕获异常影响容器其他区域，也不存在隐式默认文本回退。
   - 宿主 `dispose()` / `unmount()` 及外层 `onTeardown` 仅移除嵌套 iframe、清理
     `message` 监听与定时器，**绝不**调用 `finish` / `cancel` 或触发任何 Open
     Session 写操作。

---

## Q5. 现有测试基础设施与可运行验收 Demo 设计

### 代码库实证

1. **测试框架与分层（`vitest.config.ts`、`pnpm-workspace.yaml`、`package.json`）**：
   - 全仓使用 Vitest 5.1.0，全局强制 90% 覆盖率门槛（`branches` / `functions` /
     `lines` / `statements` 均为 90%）。
   - 测试标签分为 `unit`、`mock`、`release-e2e`：`pnpm check-ci` 运行
     `(unit or mock) and !release-e2e`；`pnpm test-coverage`
     运行全量测试与覆盖率。
   - `jsdom` 26.1.0 已在 `pnpm-workspace.yaml` catalog 中，被
     `packages/open-sdk` 与多个 `bundles/*`
     用于浏览器视图单测；`apps/cli/test/daemon-browser-host.test.ts` 与
     `daemon-mcp-shell.test.ts` 采用真实 HTTP 路由 + `node:vm`
     验证内联脚本与 JSON-RPC 闭环。
   - 仓库当前**未安装 Playwright**（`pnpm-workspace.yaml` 无 `playwright`
     依赖）。
2. **真实浏览器端到端验证策略**：
   - `unit` / `mock`
     层（`packages/mcp-apps-sdk/test/`、`packages/open-sdk/test/`、`apps/cli/test/`）：覆盖白名单授权、路径绕过、预算超限、断流/取消、协议握手、防竞态、缓存、局部报错、`hostCapabilities`
     与 CSP 头部验证，确保 90%+ 覆盖率与快速离线 CI。
   - `release-e2e` + 真实浏览器验证：启动真实构建后的 App CAR
     → 真实 CLI/Daemon 子进程 → IPC/`ipab.mcp` → Daemon 浏览器宿主 HTTP
     URL，通过系统本机无头 Chromium/Edge（CDP /
     WebSocket 协议，零新增重型第三方依赖，或由环境检测触发）在真实浏览器中加载页面并验证嵌套
     `srcdoc` iframe 真实渲染、内联 `<script type="module">` + 顶层 `await`
     执行、CSS/DOM/RPC 强隔离、CSP 拦截外链、快速切层与局部报错。
3. **面向用户验收的可运行 Demo App 设计**：
   - 参照 `bundles/open-note` / `bundles/template-viewer`
     结构，构建一个最小自包含的 **Embedded View Showcase Demo
     App**（可打包为真实 CAR 并直接通过 `ipab open`
     在 Daemon 浏览器宿主中打开供用户亲手验收），内置多楼层/多模式切换，一站式演示并可交互验证所有核心验收点：
     1. **多楼层切换（类 Craft 体验）**：至少 3 个内容寻址 Viewer
        Bundle（例如：① 原生 HTML/CSS 富卡片视图；② 含内联
        `<script type="module">` 与顶层 `await` 的交互式结构图/图表视图，支持
        `content` / `sample`
        热更新与自适应高度；③ 故意抛错的损坏 Viewer，演示局部错误隔离且不影响其他楼层）。
     2. **安全边界自检面板**：一键触发“尝试读取未授权 CID”“尝试路径穿越”“子视图尝试读取容器 DOM
        / 调用父级 MCP RPC / 发起外链
        `fetch`”，直观展示被白名单、沙箱与 CSP 拦截的结果。
     3. **可观测指标**：显示当前宿主能力（`hostCapabilities.embeddedViews`）、缓存命中状态与当前活动
        `mountSeq`/`renderSeq`，方便用户直观验收与后续 Craft 迁移对照。
