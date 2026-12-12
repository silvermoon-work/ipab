# 补充设计（Supplemental）

> Idea：`2026121202149c3f`（`mcp-apps-esm-viewer`）
> 配套文档：[Spec.md](./Spec.md)（核心架构、API 与协议规格）

---

## 1. 文件清单与包导出变更

### 1.1 `packages/mcp-apps-sdk`

- **依赖变更（`packages/mcp-apps-sdk/package.json`）**：
  - **零新增外部依赖**：不新增 `multiformats`
    等任何第三方依赖。服务端 SDK 层执行严格 CID 格式校验（非空 ASCII
    `[A-Za-z0-9]`、长度 `1..256`、拒绝空白/斜线/反斜线/百分号/控制字符），权威
    `CID.parse` 由运行时 `context.get` 链路（`apps/cli/src/ipc.ts`
    与 Store 层）强制执行。
  - 浏览器子入口 `./view` 同样保持零第三方运行时依赖，严禁导入 `zod`
    或 Node 内置模块。
- **导出入口（`packages/mcp-apps-sdk/package.json`）**：保持既有 `.` 与 `./view`
  两个导出入口不变，通过重导出暴露新 API，不破坏现有消费方。
- **新增 / 修改源码文件**：
  - `packages/mcp-apps-sdk/src/embedded-view.ts`（新增）：服务端
    `EMBEDDED_VIEW_PROTOCOL`、`DEFAULT_EMBEDDED_VIEW_TOOL_NAME`、`DEFAULT_MAX_EMBEDDED_VIEW_BYTES`、`MAX_EMBEDDED_VIEW_BYTES_CAP`、`createEmbeddedViewRegistry`、`createEmbeddedViewTool`、严格路径/CID 校验、`<meta CSP>`
    注入、`"module"` HTML 壳安全封装（含 `</script` 与 `<!--` 转义）。
  - `packages/mcp-apps-sdk/src/embedded-view-view.ts`（新增）：纯浏览器端
    `EMBEDDED_VIEW_PROTOCOL`、`detectEmbeddedViewSupport`、`createEmbeddedViewHost`、`connectEmbeddedView`
    及其抽象 DOM/Window 接口类型。
  - `packages/mcp-apps-sdk/src/index.ts`（修改）：导出 `embedded-view.ts`
    全部公共常量、函数与类型。
  - `packages/mcp-apps-sdk/src/view.ts`（修改）：导出 `embedded-view-view.ts`
    全部公共常量、函数与类型。
- **新增测试文件**：
  - `packages/mcp-apps-sdk/test/embedded-view.test.ts`（`unit`）：服务端白名单、`revoke`、CID/路径/编码绕过、超限/断流/取消/非法 UTF-8、`<meta CSP>`
    注入、`"module"` 封装与转义。
  - `packages/mcp-apps-sdk/test/embedded-view-view.test.ts`（`unit`）：`detectEmbeddedViewSupport`、`createEmbeddedViewHost`（惰性加载、LRU 缓存、失败不缓存、热更新、`mountSeq`
    防竞态、`instanceId` + `event.source`
    校验、超时诊断、局部错误隔离、`dispose` 无副作用）与 `connectEmbeddedView`。

### 1.2 `packages/open-sdk`

- **导出入口（`packages/open-sdk/package.json`）**：保持既有
  `.`、`./mcp-apps`、`./mcp-apps/view` 三个入口不变。
- **修改源码文件**：
  - `packages/open-sdk/src/mcp-apps/index.ts`（修改）：重导出
    `EMBEDDED_VIEW_PROTOCOL`、`DEFAULT_EMBEDDED_VIEW_TOOL_NAME`、`DEFAULT_MAX_EMBEDDED_VIEW_BYTES`、`MAX_EMBEDDED_VIEW_BYTES_CAP`、`createEmbeddedViewRegistry`
    及相关类型；提供 `createEmbeddedViewTool` 适配 `OpenSession`
    工具绑定签名（可直接传入 `defineMcpApp({ tools: [...] })`）。
  - `packages/open-sdk/src/mcp-apps/view.ts`（修改）：重导出
    `EMBEDDED_VIEW_PROTOCOL`、`detectEmbeddedViewSupport`、`createEmbeddedViewHost`、`connectEmbeddedView`
    及相关类型。
- **新增 / 更新测试文件**：
  - `packages/open-sdk/test/mcp-apps-embedded-view.test.ts`（`unit`）：验证
    `@ipab/open-sdk/mcp-apps` 与 `@ipab/open-sdk/mcp-apps/view` 的集成导出、与
    `createMcpAppServer` 的闭环调用，以及 teardown/unmount 不触发
    `finish`/`cancel`。

### 1.3 `apps/cli`

- **修改源码文件**：
  - `apps/cli/src/daemon-browser-host.ts`（修改）：`ui/initialize` 响应的
    `hostCapabilities` 新增 `embeddedViews: { srcdoc: true }`；不放宽任何 CSP。
  - `apps/cli/src/daemon-mcp-shell.ts`（修改）：`computeInnerHostCapabilities()`
    与 `computeInnerCaps()` 同步支持 `embeddedViews` 透传（外层显式禁用则透传
    `{ srcdoc: false }`，否则声明 `{ srcdoc: true, nestedLevel: 2 }`）。
- **新增 / 更新测试文件**：
  - `apps/cli/test/daemon-browser-host.test.ts`（修改，`unit`/`mock`）：断言
    `hostCapabilities.embeddedViews` 为 `{ srcdoc: true }` 且 `buildAppViewCsp`
    仍严格保持 `frame-src 'none'` / `connect-src 'none'` / 无 `blob:` / 无
    `unsafe-eval`。
  - `apps/cli/test/daemon-mcp-shell.test.ts`（修改，`unit`/`mock`）：断言外层禁止时透传
    `{ srcdoc: false }`、外层未禁止时声明
    `{ srcdoc: true, nestedLevel: 2 }`（覆盖 TS 控制器与内联 HTML 壳两侧）。
  - `apps/cli/test/embedded-view-e2e.test.ts`（新增，`release-e2e`）：真实 App
    CAR → CLI/Daemon 子进程 → IPC/`ipab.mcp` → Daemon Browser Host
    → 本机无头 Chromium/Edge（CDP）真实浏览器端到端验证。

### 1.4 验收 Demo 与迁移文档

- `examples/embedded-view-demo/`（新增，详见第 3 节）：自包含可构建、可直接在 Daemon
  Browser Host 运行的展示型容器 App CAR 与一键启动/打包脚本。
- `docs/embedded-views.md`（新增）：SDK 使用指南、安全边界说明及 Craft 迁移对照文档（含最低包版本占位与实现后据实回填）。

---

## 2. 测试分层与覆盖率对齐

仓库全局强制执行以下质量门禁（`vitest.config.ts` 与 `AGENTS.md`）：

1. **90% 全四项覆盖率门槛**：`branches`、`functions`、`lines`、`statements`
   均必须 `>= 90%`。所有新增源文件（`embedded-view.ts`、`embedded-view-view.ts`
   及 `open-sdk` / `cli` 改动）必须由对应的 `unit`/`mock`
   测试覆盖正常路径与所有防御性分支（非法 CID、编码绕过、目录穿越、非文件节点、超限、断流、取消、非法 UTF-8、`revoke`
   后读取、`</script>` 转义、`<head>`
   缺失时的 CSP 注入分支、`unknown`/`unsupported`/`supported` 能力分支、过期
   `mountSeq`、伪造 `event.source`/`instanceId`、超时与 `dispose`）。
2. **测试标签规范**：
   - `unit` / `mock`：离线快速执行，纳入
     `pnpm check-ci`（`--tags-filter "(unit or mock) and !release-e2e"`）与
     `pnpm test-coverage`。
   - `release-e2e`：真实构建 App
     CAR、拉起真实 CLI/Daemon 子进程、走真实 IPC/`ipab.mcp` 与 Daemon Browser
     Host，并通过本机已安装的 Chromium/Edge 无头浏览器（基于原生 WebSocket +
     Chrome DevTools
     Protocol，零新增重型 Playwright 依赖）在真实浏览器引擎中验证：
     - 嵌套 `<iframe sandbox="allow-scripts" srcdoc="...">` 实际渲染与
       `postMessage` 握手；
     - `"module"` 模式下内联 `<script type="module">` 与顶层 `await` 真实执行；
     - 子视图尝试访问 `window.parent.document`、调用宿主 MCP RPC、发起外链
       `fetch("https://example.com")` 均被浏览器沙箱与 CSP 真实拦截；
     - 离线 Store 条件下完整可用、快速切层防竞态、局部错误隔离与 teardown 不触发
       `finish`/`cancel`。
3. **包发布与构建验证**：修改后须通过根级 `pnpm check`、`pnpm build` 以及
   `@ipab/mcp-apps-sdk` / `@ipab/open-sdk` 的
   `lint-package`（`publint --strict`）。

---

## 3. 用户验收 Demo 设计（`examples/embedded-view-demo`）

为满足 `deployment`
阶段由用户亲手验收的要求，设计一个轻量、自包含、可直接通过 Daemon Browser
Host 打开的 **Embedded View Showcase Demo App**。

### 3.1 结构与运行方式

- 目录：`examples/embedded-view-demo/`
  - `src/server.ts`：零端口 MCP App 服务端，使用
    `@ipab/mcp-apps-sdk`（`startMcpApp` + `createEmbeddedViewRegistry` +
    `createEmbeddedViewTool`），启动时将 3 个内置内容寻址 Viewer
    Bundle 写入/读取并登记到会话白名单（同时保留一个**未登记**的对照 CID 供安全自检使用）。
  - `src/container-view.ts`：容器 View 页面脚本，使用 `connectMcpAppView` +
    `detectEmbeddedViewSupport` + `createEmbeddedViewHost`
    实现类 Craft 三层导航、热更新切换、缓存指示与安全自检面板。
  - `viewers/level0-html/index.html`：Level
    0 原生 HTML/CSS 视图（`mode: "html"`）。
  - `viewers/level1-esm/viewer.mjs`：Level 1 独立 ESM 视图（`mode: "module"`）。
  - `viewers/level2-broken/viewer.mjs`：Level
    2 故障隔离演示视图（`mode: "module"`）。
  - `scripts/run-demo.mjs`：一键打包 3 个 Viewer Bundle + 容器 App CAR 并通过
    `ipab exec <demo.car>` 启动 Daemon Browser Host（输出可直接点击的 Web UI
    URL，离线可用）。

### 3.2 交互验收场景清单

打开 Demo 后，用户可在浏览器内直观操作并验证以下 4 组能力：

1. **类 Craft 三层导航（Level 0 / Level 1 / Level 2）**：
   - **Level 0 — 原生 HTML
     Viewer（`mode: "html"`）**：展示无任何前端框架依赖的富排版卡片视图，演示
     `connectEmbeddedView` 握手、`render`
     载荷渲染与自定义样式完全隔离（子视图内故意定义全局
     `body { background: ... }`，容器样式不受影响）。
   - **Level 1 — ESM Module Viewer（`mode: "module"`）**：包含原生顶层
     `await`（例如异步初始化状态）与交互式计数器/节点列表，结合 `ResizeObserver`
     动态调整高度，验证内联 `<script type="module">` 在严格 CSP 下开箱工作。
   - **Level 2
     — 损坏/报错 Viewer（`mode: "module"`）**：主动抛出运行时错误（并附带切换“初始化超时”子开关），验证仅预览区显示清晰局部错误提示（无隐式默认文本回退），容器侧栏导航、顶部状态栏与切回 Level
     0/1 完全正常。
2. **`content` / `sample` 模式热更新**：
   - 顶部提供 `content` / `sample` 切换按钮；在 Level 0 或 Level
     1 下切换时，子视图内的交互计数/挂载时间戳保持不变，仅数据区即时刷新，直观证明零重载
     `render` 热更新。
3. **快速切层与缓存可观测面板**：
   - 实时展示当前宿主能力（`hostCapabilities.embeddedViews`）、当前
     `mountSeq`、缓存命中状态（`HIT` /
     `MISS`）以及一键“快速连续切换 0→1→2→0”压力按钮，验证过期异步响应不会覆盖最终选中层。
4. **安全边界自检面板（一键执行并展示真实拦截结果）**：
   - **未授权 CID 测试**：尝试调用 `ipab_embedded_view_load`
     读取未登记白名单的合法 CID → 展示服务端明确拒绝错误；
   - **路径穿越与编码绕过测试**：尝试读取 `../secret.txt` 与
     `%2e%2e%2fsecret.txt` → 展示服务端校验拦截；
   - **沙箱 DOM / Parent 访问隔离测试**：在子视图内触发读取
     `window.parent.document` 与尝试伪造父级 MCP RPC → 展示浏览器
     `SecurityError` 拦截；
   - **CSP 外链拦截测试**：在子视图内触发 `fetch("https://example.com/probe")`
     → 展示 CSP `connect-src 'none'` 拦截错误。
