# 补充设计：`@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）

> 所属 Idea：`202612061518b5b5`（`open-sdk-mcp-apps`），总追踪 Idea：`202612061518501a`（`ga-release-roadmap`
> / M2）。
> 与同目录
> [Spec.md](./Spec.md)（核心设计，回应问题 1–6）配套使用，本文件详细回应
> `research-scope/Spec.md` 问题 7–9。

## 其他补充问题（调研结果与工程落地）

### 补充问题 7：MCP Apps 前端资源打包与内联交付策略

#### 7.1 单文件内联 HTML 的必要性

在 MCP Apps 规范中，`ui://` 资源通过单次 `resources/read` 以
`text/html;profile=mcp-app`
返回。结合最小权限 CSP（`connectDomains: []`、`resourceDomains: []`）与 iframe
sandbox（无 `allow-same-origin`），视图不能依赖相对路径加载外部 `.js` / `.css`
文件。因此所有视图脚本与样式必须在构建期打包并内联进单个 HTML 文件。

#### 7.2 兼容 `ipab-prebuild` 与 Bundle 校验的构建方案

不引入额外第三方 Vite 插件（如 `vite-plugin-singlefile`），完全复用仓库
`pnpm-workspace.yaml` 既有的 `esbuild` 与 `vite`：

1. **轻量纯 TS/DOM 视图（`bundles/open-note`）**：
   - 在 `bundles/open-note/scripts/ipab-prebuild.mjs` 中保留现有 `app.cjs` 与
     `web/note.js` 构建；
   - 新增一次 `esbuild`
     内存构建：`entryPoints: ["src/mcp-view.ts"]`、`platform: "browser"`、`format: "iife"`、`target: "es2022"`、`bundle: true`、`write: false`；
   - 将输出脚本文本中的 `</script` 安全转义为 `<\/script`，连同内联 `<style>`
     模板直接写入 `$IPAB_BUILD_DIR/mcp/editor.html`；
   - 在 `bundles/open-note/ipab.yaml` 的 `resources` 列表中增加 `mcp`（保留
     `web`）；运行期 `renderHtml`
     支持两种合法来源：（a）构建期内联导入/字符串常量（零运行时
     I/O），或（b）通过 `@ipab/open-sdk/mcp-apps` 注入的受限
     `readAppAsset("resources/mcp/editor.html")`（内部基于
     `OpenHostContext.readFile(context.appCid, path, options)`，校验
     `safePath`、上限 `2 MiB`、支持 `AbortSignal`；不存在
     `ipab.readResource`）。
2. **React 视图（`bundles/testcase-viewer`）**：
   - 在 `bundles/testcase-viewer/scripts/ipab-prebuild.mjs` 中保留现有 `app.cjs`
     与 `--folder` 分支（`runBundleViewer` / `bundle-viewer-sdk`）所需的
     `web/` 构建，并为 CID 分支的独立 Web 渲染适配产出基于共享 `CaseViewer`
     组件的轻量 SSR + 初始数据注入 + Web 入口产物；
   - 新增 `esbuild`
     浏览器打包任务（`entryPoints: ["src/web/mcp-view.tsx"]`、`platform: "browser"`、`format: "iife"`、`target: "es2022"`、`bundle: true`、`write: false`，复用
     `react` / `react-dom` alias 确保单实例），并读取 `src/web/style.css`
     一并内联组装为单文件 HTML 写入
     `$IPAB_BUILD_DIR/mcp/viewer.html`（运行期同样通过构建期内联常量或受限
     `readAppAsset("resources/mcp/viewer.html")` 提供）；
   - 在 `bundles/testcase-viewer/ipab.yaml` 的 `resources` 列表中增加
     `mcp`（保留 `web`）。
3. **体积与 Bundle 校验约束**：
   - 单文件 HTML 建议控制在 raw `< 2 MiB`（`open-note` 约 ~30
     KiB，`testcase-viewer` 含 React 压缩后约 ~250 KiB），远低于 MCP
     JSON-RPC 与 Bundle 读取限制；
   - 保持现有 `ipab-prebuild` 产出的
     `app.cjs`、`supported-schemas.car`、`resources/web/...` 与
     `resources/mcp/...` 路径全部通过 `safePath` 与 IPAB App Bundle 构建校验。

---

### 补充问题 8：CLI stdio MCP 桥接的进程隔离与协议洁净性

#### 8.1 stdout / stderr 严格隔离

stdio MCP 传输对 `stdout`
字节流高度敏感，任何非 JSON-RPC 文本都会导致宿主解析失败并断连。`ipab mcp`
强制执行以下隔离规则：

1. **主进程流隔离**：
   - `StdioServerTransport` 独占 `process.stdout`；
   - `ipab mcp`
     自身所有状态提示、Daemon 启动诊断（`onDiagnostic`）、错误堆栈及调试日志统一写入
     `process.stderr`；
   - 进程内禁止任何库或代码直接调用 `console.log`。
2. **受管子进程流隔离**：
   - 桥接器启动 Open App 子进程（`dist/child.js`）时固定使用
     `stdio: ["ignore", "pipe", "pipe", "ipc"]`，不继承宿主 `stdin`/`stdout`；
   - 子进程 `stdout` 仅读取首行（以 `\n` 截断，单行上限 `64 KiB`），使用
     `@ipab/bundle/open` 的 `parseOpenDescriptor` 严格解析；
   - 首行之后子进程产生的任何 `stdout` 以及全部 `stderr` 均加上
     `[ipab-mcp][<sessionId>] ` 前缀转发至桥接进程的
     `process.stderr`，绝不污染桥接 `stdout`。

#### 8.2 受管进程并发状态机、超时与错误映射

- **受管运行器抽取（`startManagedPreparedApp`）**：从
  `apps/cli/src/cli-daemon.ts` 抽出通用受管运行器
  `startManagedPreparedApp`，返回
  `{ ready: Promise<OpenDescriptor>, exited: Promise<RunExit>, close(): Promise<void> }`：
  - 子进程启动后立即**并行**启动 IPC 转发循环（`client.runs.ipc`）与
    `stdout` 首行 `OpenDescriptor` 读取（`stderr` 与首行后的 `stdout`
    持续转发至桥接 `process.stderr`）；
  - 通过统一的 **exactly-once** 收尾保证每次会话仅执行一次：drain IPC →
    调用 `client.runs.finish` → 释放并发槽位 → 撤销工具/资源路由并向上游发送
    `notifications/tools/list_changed` 与
    `notifications/resources/list_changed`。
- **并发受管会话上限（原子预留）**：单 `ipab mcp` 实例默认最多同时托管 `8`
  个受管 Open App 子进程，**启动前原子预留槽位**，上限同时计入 `starting` 与
  `active` 两种状态；达到上限时立即拒绝新 `ipab_open` 并提示调用
  `ipab_list_sessions` / `ipab_close_session` 释放旧会话。
- **启动握手超时**：子进程启动后等待 `ready`（首行 `OpenDescriptor`）与下游
  Streamable HTTP `initialize` 的总超时默认
  `15_000ms`；超时即调用 `close()` 触发统一收尾并返回可操作错误。
- **下游调用超时**：桥接器转发 `tools/call` 与 `resources/read` 默认超时
  `30_000ms`（与 `@ipab/open-sdk` `startOpenApp` 的 `http.requestTimeout`
  对齐）。
- **错误映射与已关闭会话保护**：子进程提前退出、目标解析失败、不支持的 Bundle
  类型、下游 HTTP/JSON-RPC 失败以及针对**已关闭会话前缀**的 `tools/call` /
  `resources/read` 均立即返回标准错误响应（`isError: true` 或 JSON-RPC
  error，携带清晰原因与恢复建议），避免跨旧会话误路由或导致桥接主进程崩溃。

#### 8.3 进程清理与异常断连回收

- **触发源**：监听 `process.stdin` 的 `end` / `close`
  事件、`Server.onclose`、`SIGINT` 与 `SIGTERM`。
- **有序回收**：
  1. 标记桥接器进入 `closing` 状态，拒绝新的 `ipab_open` 请求；
  2. 并发关闭所有下游 MCP Client，并对所有 `starting` / `active` 会话调用
     `close()`（向子进程发送 `SIGTERM`）；
  3. 等待最多 `2000ms` 宽限期（与 `runPreparedApp`
     策略一致），对仍未退出的子进程发送 `SIGKILL`（计时器调用 `.unref()`）；
  4. 通过每个会话的统一 exactly-once 收尾完成 IPC drain 与
     `client.runs.finish(runId, { code, signal, cancellation })`，随后关闭
     `CliClientHandle`，确保无孤儿进程与悬挂 Run。
- **单会话异常退出**：当某个子进程意外退出或 Finish 自行退出时，由其
  `exited` 触发统一 exactly-once 收尾：drain IPC、调用
  `runs.finish`、释放槽位、移除该
  `sessionId` 的工具与资源路由并向上游发送 `notifications/tools/list_changed` 与
  `notifications/resources/list_changed`，不影响其他并发会话；后续对该旧前缀的任何调用立即返回错误。

---

### 补充问题 9：自动化测试、参考宿主与真实宿主验证路径

#### 9.1 分层自动化测试矩阵与 90% 覆盖率保障

仓库 `vitest.config.ts` 强制四项覆盖率阈值均为
**90%**（`branches / functions / lines / statements >= 90`），并区分
`unit`、`mock`、`release-e2e` 三类标签。各包测试设计如下：

1. **`packages/open-sdk`（`unit`）**：
   - **服务端契约测试**（`test/mcp-apps-server.test.ts`）：
     - `defineMcpApp` 参数与 URI 校验（非法非
       `ui://`、重复名称、引用未声明视图）；
     - `createMcpAppServer` 注册 `ui://`
       资源、`MIME = text/html;profile=mcp-app`、默认离线 CSP、`_meta.ui.resourceUri`
       与 `_meta["ui/resourceUri"]` 双键输出，以及 `_meta.ui.visibility` 独立于
       `resourceUri` 序列化（`session_state` 不绑定 `resourceUri` 时仍输出
       `_meta: { ui: { visibility: ["app"] } }`）；
     - Stateless `tools/call` 不依赖 `getClientCapabilities()`，始终静态声明
       `_meta.ui` 并返回完整纯文本 `content` 与 `structuredContent`；独立测试
       `initialize` 能力检测辅助函数（校验必需字段
       `extensions["io.modelcontextprotocol/ui"].mimeTypes`）；
     - `readAppAsset` 受限封装测试（`safePath` 校验、`2 MiB` 上限、`AbortSignal`
       取消与 `context.readFile(context.appCid, path, options)` 委派）；
     - 读写 vs 只读 Session 的生命周期工具暴露差异与写操作拒绝；
     - `runMcpApp` 启动、关闭与 `OpenDescriptor`
       完整性，同时回归验证根入口现有测试零破坏。
   - **浏览器视图客户端测试**（`test/mcp-apps-view.test.ts`，`jsdom` 环境）：
     - `ui/initialize` → `ui/notifications/initialized` 握手与 `hostContext`
       接收；
     - 读取 `#ipab-mcp-app-config` 中 `toolMap` 将 `callTool(logicalName, args)`
       映射为带前缀的实际工具名，以及无该标签时默认恒等映射；
     - `ui/notifications/tool-input`、`ui/notifications/tool-result`、`ui/notifications/host-context-changed`
       回调；
     - `callTool` 成功/错误/超时处理、`updateModelContext`
       作为 JSON-RPC 请求（携带
       `id`、等待响应与错误处理）及防抖去重；
     - `ui/resource-teardown` 清理定时器与事件监听，验证不再发起任何后续
       `postMessage`。
2. **`apps/cli`（`unit` / `mock`）**：
   - `test/mcp-bridge.test.ts`：通过内存双工流连接 `ipab mcp`
     桥接器与模拟受管 Open App（测试真实 `StreamableHTTPServerTransport`）：
     - 验证桥接 `stdout`
       仅输出合法 JSON-RPC 帧（注入子进程杂散 stdout/stderr 均被隔离至 stderr）；
     - 验证 `ipab_open` → `notifications/tools/list_changed` &
       `resources/list_changed` → 调用映射展示工具 → `resources/read` 转发
       `ui://` 内容与 CSP，验证请求/响应双向 URI 改写（`contents[].uri`
       反向改写为
       `ui://s1--<rest>`）以及安全 JSON 转义注入 `#ipab-mcp-app-config`
       `toolMap`；
     - 验证多会话并发路由隔离、`starting` + `active` 合并计数 8
       槽位原子预留与超限拒绝、单子进程退出统一 exactly-once 收尾，以及对已关闭会话前缀的调用立即返回错误；
     - 验证 `stdin` EOF / `SIGINT` 时全部受管子进程与 Run 均被可靠清理。
3. **`bundles/open-note` 与 `bundles/testcase-viewer`（`unit` +
   `release-e2e`）**：
   - `open-note`：Markdown 分块解析边界测试、`update_note` 在 `OpenSession`
     串行队列内的原子 `expectedRevision` 冲突拒绝与 `force: true`
     强制覆盖测试、增强
     `NoteDraft` 冲突解决测试、MCP Apps 视图在 `jsdom`
     中的选区共振/轮询刷新/Apply 携带 `expectedRevision` 与冲突条交互测试、Web
     UI 与双格式回归测试、真实构建后 `resources/mcp/editor.html` 产物校验；
   - `testcase-viewer`：只读 Format 加载与拒绝写入测试、MCP Apps
     视图选区共振测试、`--folder`（`runBundleViewer`）兼容分支与 CID
     分支专用轻量 SSR + 初始数据注入 + `CaseViewer` 独立 Web UI
     适配回归测试、真实构建后 `resources/mcp/viewer.html` 产物校验。

**90% 覆盖率保障策略**：

- 将协议编解码、URI 映射、Markdown 分块、冲突状态机与 CSP 规范化抽离为纯函数模块，由确定性单元测试直接覆盖所有分支；
- 对浏览器 `window` / `postMessage` 与 CLI `spawn` / `DaemonClient`
  边界采用轻量依赖注入接口，避免不可达分支，确保 `pnpm run test-coverage` 在
  `packages/open-sdk`、`apps/cli`、`bundles/open-note`、`bundles/testcase-viewer`
  均稳定达到 90% 以上。

#### 9.2 官方参考宿主（`basic-host`）验证路径

用于在不依赖特定编辑器版本的情况下验证 MCP Apps `2026-01-26` 协议互操作性：

1. 启动目标 Bundle（如 `ipab open --no-open <open-note-cid>`）获取
   `OpenDescriptor.interfaces.mcp.url`（或通过支持 Streamable HTTP 代理连接
   `ipab mcp`）；
2. 使用官方 `@modelcontextprotocol/ext-apps` 参考宿主
   `basic-host`（例如临时在独立目录运行官方 `examples/basic-host` 并指向
   `SERVERS='["http://127.0.0.1:<port>/mcp"]'`）；
3. 核验：工具列表正确识别 `_meta.ui.resourceUri` → 调用 `show_note` /
   `show_testcase` 正确渲染 `ui://` iframe → `ui/initialize`
   握手成功 → 点击区块发出 `ui/update-model-context` → 外部调用 `update_note`
   后视图在 1.5s 内刷新 revision（脏草稿时显示冲突条）。

#### 9.3 VS Code 真实宿主实测步骤

1. 在工作区 `.vscode/mcp.json` 配置固定入口：
   ```json
   {
     "servers": {
       "ipab": {
         "type": "stdio",
         "command": "ipab",
         "args": ["mcp"]
       }
     }
   }
   ```
2. **读写闭环实测（`bundles/open-note`）**：
   - 在 Copilot Chat 中发送：“请用 ipab 打开 `<note-bundle-cid-or-path>`”；
   - 确认 Agent 调用 `ipab_open` 后自动调用 `s1__show_note`，对话流内直接渲染
     `open-note` 嵌入 UI；
   - 点击某个 Markdown 段落块并在对话中说“把刚才选中的这一段改得更简洁”
     → 确认 Agent 通过 `ui/update-model-context` 精准识别所选区块并调用
     `s1__update_note` → 确认 UI 自动刷新到新 revision；
   - 在 UI 编辑框输入未提交草稿，同时让 Agent 再次调用 `s1__update_note`
     → 确认 UI 不覆盖本地草稿并展示冲突提示条，分别验证“保留本地并强制应用”与“放弃本地重新加载”；
   - 关闭对话中的 UI 面板 → 确认 `ipab_list_sessions`
     显示会话仍存活且未触发 Finish；再次调用 `s1__show_note` 可重新渲染；
   - 显式执行 Checkpoint（确认返回中间 CID 且会话保持打开）与 Finish（确认返回最终 Bundle
     CID、存回 IPAB 并关闭会话）。
3. **只读闭环实测（`bundles/testcase-viewer`）**：
   - 在对话中打开目标 test case Bundle，确认直接渲染只读 `ui://` 视图；
   - 选中拓扑节点、步骤或断言区域并在对话中讨论，确认上下文共振生效；
   - 尝试要求 Agent 修改该用例，确认无写入工具且任何写尝试被明确拒绝。
4. **回退验证**：
   - 使用普通不支持 MCP
     Apps 的 MCP 客户端（如仅支持标准 tools 的测试客户端）调用 `show_note` /
     `read_entry` / `update_note` / `show_testcase`，验证纯文本与
     `structuredContent` 完整可用；
   - 通过 `OpenDescriptor.interfaces.web.url` 在浏览器打开独立 Web UI，以及运行
     `testcase-viewer --folder <dir>`，确认原有访问路径完全正常。
