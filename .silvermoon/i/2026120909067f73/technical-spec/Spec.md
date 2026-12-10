# 核心设计：Phase 3 — 既有 SDK 与 CLI 使用方可感知变更清单（Q1–Q4）

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 配套补充设计：[Supplemental.md](./Supplemental.md)（Q5–Q8 内部实现、安全边界、内置 Bundle 迁移与全仓配置同步方案）。
>
> 本文聚焦回答 `research-scope` 中您标记为「用户关注」的
> **Q1–Q4**，逐一盘点本次 Phase
> 3 调整中对**使用方（App 开发者与 CLI/MCP 用户）可感知的公开接口与行为变更**。

---

## 变更总览

| 对象                      | 定位结论                                                                    | 是否有使用方可感知变更                   | 核心变更摘要                                                                                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ipab/open-sdk`          | Layer 2 纯单轨 Open 领域框架（基于 `@ipab/app-sdk` + `@ipab/mcp-apps-sdk`） | **有（破坏性收口）**                     | 彻底移除双轨 Web UI（`web` 选项与 `@ipab/web-app-sdk` 依赖）、移除回环 HTTP `/mcp` 与 `stdout OpenDescriptor`，统一走 `openChannel("ipab.mcp")`；移除旧 `toolMap` 辅助导出；`context` 升级为 Layer 0 `IpabAppContext`（可选，默认 `getAppContext()`）。 |
| `@ipab/web-app-sdk`       | 独立本地 Web App SDK（与 MCP 无关）                                         | **无破坏性变更（向后兼容增量对齐）**     | 保留全部既有导出与行为；`runWebApp({ context })` 兼容接受 Layer 0 `IpabAppContext` 与旧 `WebAppContext`，且 `context` 可省略（默认 `getAppContext()`）。                                                                                                |
| `@ipab/bundle-viewer-sdk` | **下线移除**（不再维护“Web 版 Open”）                                       | **有（包与模板移除）**                   | 移除 `@ipab/bundle-viewer-sdk` 包与 `templates/bundle-viewer`；`ipab init` 模板列表不再包含 `bundle-viewer`；只读查看 Bundle 统一走 `@ipab/open-sdk`（只读 Open App）。                                                                                 |
| CLI `ipab open`           | 通过 Daemon 本地浏览器伪 Agent Host 打开纯 MCP App                          | **有（正面行为收敛，交互细节略有差异）** | `ipab open <target>` 仍可自动打开系统浏览器，但打开的是 Daemon 托管的「本地浏览器伪 Agent Host」渲染的 MCP App View，而非 App 自启的独立 Web Server；关掉浏览器标签页不再依赖独立 Web 连接保活，且可与 Agent Host 共享同一 Session。                    |

---

## Q1. `@ipab/open-sdk` 对外接口与行为变更

### 1.1 依赖与分层变化（使用方可见）

- **移除依赖**：移除 `@ipab/web-app-sdk`。
- **新增依赖**：依赖 `@ipab/app-sdk`（Layer 0）与 `@ipab/mcp-apps-sdk`（Layer
  1），保留 `@ipab/bundle`、`@modelcontextprotocol/sdk`、`zod`。
- **包说明**：从“Optional local Web UI and official MCP interfaces for IPAB Open
  apps”收敛为构建在 `@ipab/app-sdk` 与 `@ipab/mcp-apps-sdk` 之上的 IPAB
  Open 文档领域框架。

### 1.2 主入口 `@ipab/open-sdk` 导出变更明细

| 导出符号                                                                             | 状态               | 变更说明与替代方案                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defineModel`, `defineAction`, `defineFormat`, `defineOpenApp`, `supportedTypes`     | **保持不变**       | Open 文档模型、动作、格式加载/保存与类型声明 API 完全不变。                                                                                                                                                                                                                                                                           |
| `createOpenSession`, `OpenSession`, `SessionFor`, `OpenStorage`, `OpenSessionReport` | **保持不变**       | 事务、快照、Checkpoint、Finish、Cancel、重试与只读语义完全不变。                                                                                                                                                                                                                                                                      |
| `defineEditor`, `OpenEditor`, `Editor`                                               | **字段收敛**       | 移除 `OpenWebInterface` 类型与 `editor.web` 可选字段；不再在编辑器声明中挂载 Web UI 工厂。                                                                                                                                                                                                                                            |
| `OpenWebInterface`                                                                   | **移除**           | 彻底移除双轨 Web UI 声明类型。                                                                                                                                                                                                                                                                                                        |
| `startOpenApp`, `OpenApp`, `OpenAppOptions`                                          | **移除**           | 原先负责启动回环 HTTP `/mcp` + `runWebApp` + 打印 `stdout OpenDescriptor`，单轨化后由 `@ipab/open-sdk/mcp-apps`（`runMcpApp` / `startOpenMcpApp`）或 `@ipab/mcp-apps-sdk`（`startMcpApp`）取代。                                                                                                                                      |
| `runOpenApp`, `RunOpenAppOptions`                                                    | **签名收口**       | 移除 `web` 与 `onDescriptor` 选项；`mcp` 工厂切换为基于 `openChannel("ipab.mcp")` 承载；`context` 改为可选（默认通过 `@ipab/app-sdk` 的 `getAppContext()` 获取并校验 `requireOpenExtension`）；返回值不再包含 `descriptor: OpenDescriptor`，改为暴露 `channel: IpabChannel` 与 `session` / `closed` / `close` / `cancel` / `finish`。 |
| `parseOpenInput`                                                                     | **行为收敛**       | 继续解析单一内容 Bundle CID；`--no-open` 若传入仍可被静默忽略以兼容既有 argv（实际是否弹浏览器由 CLI/Daemon 控制，App 进程不再自己弹浏览器），不再依赖 `parseOpenDescriptor` 做假 URL 构造校验。                                                                                                                                      |
| `OpenHostContext`, `createHostStorage`, `readOpenFile`                               | **签名升级与对齐** | `OpenHostContext` 对齐为 `IpabAppContext & IpabOpenSessionExtension`（不再继承 `WebAppContext`，不再要求 `readFile` / `inspectBundle`）；`createHostStorage` 基于 Layer 0 `context.get` 与 `open-session` 扩展实现；`readOpenFile` 内部直接委托 `@ipab/app-sdk` 的 `readBoundedStream`（签名保持兼容）。                              |

### 1.3 子路径 `@ipab/open-sdk/mcp-apps` 导出变更明细

| 导出符号                                                                                                                                                                                                                                                               | 状态                                  | 变更说明                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_APPS_PROTOCOL_VERSION`, `MCP_APPS_EXTENSION_ID`, `MCP_APPS_MIME_TYPE`, `MAX_MCP_APP_ASSET_BYTES`, `normalizeCsp`, `hasMcpAppsUiCapability`, `McpAppVisibility`, `McpAppCsp`, `NormalizedMcpAppCsp`, `ReadAppAsset`, `McpAppViewRenderContext`, `McpAppToolResult` | **直接重导出自 `@ipab/mcp-apps-sdk`** | 零重复实现，类型与常量值与 Layer 1 完全一致。                                                                                                                                                                                                                                                                                                         |
| `createAppAssetReader`                                                                                                                                                                                                                                                 | **委托至 `@ipab/mcp-apps-sdk`**       | 接收 `Pick<IpabAppContext, "appCid"                                                                                                                                                                                                                                                                                                                   | "get">`（不再接收旧 `readFile`），直接复用 `@ipab/mcp-apps-sdk`的`createAppAssetReader`。 |
| `defineMcpApp`, `McpAppDefinition`, `McpAppViewDefinition`, `McpAppToolBinding`, `McpAppLifecycleToolsOptions`, `CreateMcpAppServerOptions`                                                                                                                            | **保持 Open 领域封装**                | 保留面向 `OpenSession<Model, Actions>` 的强类型封装（`view.renderHtml(session, ctx)`、`tool.handler(input, { session, signal })`、`lifecycleTools`），并透传 `domain` / `permissions` 等 Phase 2 新增视图元数据字段。                                                                                                                                 |
| `createMcpAppServer`                                                                                                                                                                                                                                                   | **内部委托至 `@ipab/mcp-apps-sdk`**   | 保留 `(definition, session, options?) => McpServer` 签名与内置生命周期工具（`session_state`、`checkpoint`、`finish`、`cancel`），底层改为将 Open 定义适配为 Layer 1 `McpAppDefinition` 后调用 `@ipab/mcp-apps-sdk` 的 `createMcpAppServer`，消除重复注册代码。                                                                                        |
| `runMcpApp`, `RunMcpAppOptions`                                                                                                                                                                                                                                        | **传输切换 + 选项收敛**               | 移除 `web` 与 `onDescriptor` 选项；`context` 可选（默认 `getAppContext()`）；底层通过 `@ipab/mcp-apps-sdk` 的 `startMcpApp`（`openChannel("ipab.mcp")`）建立零端口 MCP 连接，不再启动回环 HTTP `/mcp` 或向 `stdout` 打印 `OpenDescriptor`；`finish` / `cancel` 时在关闭 channel 前排空在途响应并正确调用 `cancelOpenSession` / `submitBundleResult`。 |

### 1.4 子路径 `@ipab/open-sdk/mcp-apps/view` 导出变更明细

| 导出符号                                                                                                                                                                                                                                                                | 状态                                       | 变更说明                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connectMcpAppView`, `McpAppRpcError`, `MCP_APPS_PROTOCOL_VERSION` 及全部 View 类型（`McpAppInfo`, `McpAppHostContext`, `McpAppToolCallResult`, `McpAppModelContextParams`, `McpAppPollingOptions`, `McpAppPoller`, `ConnectMcpAppViewOptions`, `McpAppViewClient` 等） | **直接重导出自 `@ipab/mcp-apps-sdk/view`** | 零重复实现；新增暴露 Layer 1 的 `McpAppHostCapabilities`、`McpAppReadResourceResult`、`McpAppSizeChangedParams` 与 `readResource` / `notifySizeChanged` 能力。 |
| `MCP_APP_CONFIG_ELEMENT_ID`, `readToolMapFromDocument` 及 `ConnectMcpAppViewOptions.toolMap`                                                                                                                                                                            | **移除**                                   | Phase 2 单 Session 虚拟化后，`Session Shell` 已在协议层透明隔离并路由工具名，App View 不再需要 `<script id="ipab-mcp-app-config">` 或 `toolMap` 前缀映射。     |

### 1.5 使用方可感知的运行时行为变化

1. **零端口与零 `stdout` 协议占用**：Open
   App 进程不再监听任何本地 TCP 端口，也不再占用 `stdout` 输出 `OpenDescriptor`
   JSON；普通日志不会再误触发 `Invalid OpenDescriptor`。
2. **只写一套 UI**：Open App 只需提供 MCP App View（`ui://...`），无需再编写
   `@ipab/web-app-sdk` 前端。
3. **不兼容旧的无 `openChannel` 宿主**：由于彻底移除回环 HTTP `/mcp` 与
   `OpenDescriptor` 双轨，新版 `@ipab/open-sdk` 要求运行在支持 Phase 1/2
   `abiVersion >= 1` 与 `openChannel("ipab.mcp")` 的 IPAB Daemon 中。

---

## Q2. `@ipab/web-app-sdk` 对外接口与行为变更

**结论：保持完全向后兼容，无破坏性接口或行为变更，仅增加对 Layer 0
`@ipab/app-sdk` 的平滑对齐。**

| 层面                                                                                      | 变更详情                                                                                                                                                           | 对使用方的影响                                                                                             |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| **长期定位**                                                                              | 明确为**与 MCP 场景无关的独立本地 Web App SDK**，用于需要自托管本地浏览器 UI、不参与 MCP / Open 协作的 Node IPAB App。                                             | 既有纯 Web App 与 `templates/web-app` 继续正常使用，无需迁移。                                             |
| **依赖变化**                                                                              | 新增对 `@ipab/app-sdk` 的依赖（用于读取 `getAppContext()` 与兼容 `IpabAppContext.get`）。                                                                          | 对使用方透明。                                                                                             |
| **`WebAppContext` 与 `RunWebAppOptions.context`**                                         | `RunWebAppOptions.context` 放宽为 `WebAppContext \| IpabAppContext` 且变为**可选**（省略时自动调用 `getAppContext()`）；旧的 `{ appCid, readFile }` 仍 100% 兼容。 | **完全向后兼容**；新代码可直接写 `runWebApp({ frontendRoot, handlers })` 而无需手写 `declare const ipab`。 |
| **`defineWebAppMethod`, `runWebApp`, `PayloadLimitError`, `./browser` (`connectWebApp`)** | 全部签名、消息协议、Payload 限制、资源下载与断连宽限期行为**保持不变**。                                                                                           | 无可感知破坏性变更。                                                                                       |

---

## Q3. `@ipab/bundle-viewer-sdk` 下线的使用方可感知影响

**结论：彻底移除 `@ipab/bundle-viewer-sdk` 包与
`templates/bundle-viewer`，不再保留“Web 版 Open”轨道。**

| 受影响面                             | 可感知变更                                                                                                                                                            | 替代方案                                                                                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **npm 包 `@ipab/bundle-viewer-sdk`** | 从 workspace、构建图、`scripts/package-smoke.mjs`（冒烟包数由 9 减至 8）与 `.github/workflows/publish-npm.yaml` 中移除（该包仅在 `0.1.0-rc.0`，从未发布正式 `1.0`）。 | 查看只读 Content Bundle 统一使用 `@ipab/open-sdk` 编写只读 Open App（仅声明 `load`、不声明 `save` 与写 Action），同时支持 MCP Host 与 CLI 本地浏览器打开。     |
| **CLI 脚手架 `ipab init`**           | `seedTemplateNames` 从 `["node", "web-app", "bundle-viewer"]` 收敛为 `["node", "web-app"]`（后续可按需另增 `mcp-app` 模板）；移除 `templates/bundle-viewer`。         | 运行 `ipab init --template bundle-viewer` 将返回模板不存在错误；引导用户按场景选择 `node`、`web-app` 或直接基于 `@ipab/open-sdk` / `@ipab/mcp-apps-sdk` 开发。 |
| **`bundles/testcase-viewer`**        | 移除对 `@ipab/bundle-viewer-sdk` 的依赖与 `--folder` 专用 Web Viewer 分支；统一走 `@ipab/open-sdk` 单轨 MCP App。                                                     | 本地文件夹预览直接复用 `ipab open <local-folder>`（Daemon 侧已有 `localInput` 快照机制，以只读 Content Bundle CID 传入 App）。                                 |
| **`bundles/template-viewer`**        | 移除对 `@ipab/bundle-viewer-sdk` 的依赖，迁移为基于 `@ipab/open-sdk` 的只读 MCP App（或随测试迁移验证）。                                                             | 通过 `ipab open`（CLI 本地浏览器伪 Agent Host 或 MCP Host）打开查看模板 Bundle。                                                                               |

---

## Q4. CLI `ipab open` 与本地浏览器伪 Agent Host 的用户可感知行为

引入 Daemon 本地浏览器伪 Agent Host（Standalone MCP App Host）替代 Open
App 自带 Web Server 后，CLI 使用方的可感知行为如下：

| 场景                                         | 之前（Open App 自带 Web UI）                                                                            | 之后（Daemon 本地浏览器伪 Agent Host）                                                                                                                                                                                      | 用户可感知变化                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **`ipab open <cid>`（默认）**                | App 进程自启临时 HTTP Web Server 并直接打开 `http://127.0.0.1:<appPort>/`。                             | Daemon 启动纯 MCP App（经 `openChannel("ipab.mcp")`），CLI 自动打开系统浏览器访问 Daemon 托管的本地伪 Agent Host URL（`http://127.0.0.1:<daemonPort>/ui/sessions/<sessionId>?token=...`），页面内渲染 App 的 `ui://` View。 | **体验保持一致**（仍自动弹浏览器可见可交互界面），但打开的是与 MCP Host **完全同一套 UI**。 |
| **`ipab open <cid> --no-open`**              | 不弹浏览器，输出/持有回环 `webUrl` 与 `mcpUrl`。                                                        | 不弹浏览器，App 仍通过 `openChannel("ipab.mcp")` 运行在 Daemon Session 中，CLI 在需要时可输出本地浏览器伪 Agent Host URL 供用户手动打开，或供 Agent 通过 MCP 接管。                                                         | 无回环 `/mcp` 端口暴露；手动打开浏览器仍随时可用。                                          |
| **本地目录输入 `ipab open ./dir`**           | Daemon 快照本地目录为临时 CID 传入 App，Open App 按 CID 打开。                                          | 保持完全一致；对于只读 Viewer（如 `testcase-viewer`），不再需要单独的 `--folder` Web Viewer 分支。                                                                                                                          | 本地目录预览与 CID 打开体验彻底统一。                                                       |
| **关闭浏览器标签页 / 刷新 / 重开**           | 关闭浏览器标签页不会关闭 MCP 服务（`closeOnLastDisconnect: false`），但刷新依赖 App 自己的 Web Server。 | 关闭浏览器标签页仅断开伪 Agent Host 视口，**不终止** Open Session 与 App 进程；用户可重新打开同一 URL 恢复视图，也可在终端 `Ctrl+C` 或在 UI 中点击 `Finish` / `Cancel` 结束会话。                                           | 与原有“关页不误提交”语义一致，且刷新/重开更稳定。                                           |
| **CLI 与 Agent Host 多端协作**               | 以前 CLI 的 Web UI 与 MCP 走两套前端与接口，状态同步靠各自轮询/事件。                                   | CLI 浏览器伪 Agent Host 与 VS Code / Claude 等 Agent Host **复用同一 `SessionRegistry` 会话与同一 `ipab.mcp` 信道**，用户在浏览器里做的修改与 Agent 调用工具看到的 `OpenSession` 实时同源。                                 | 人机协作无缝统一。                                                                          |
| **Checkpoint / Finish / Cancel 与退出码**    | 通过 Web UI 按钮或 MCP 工具触发，CLI 等待 `closed` 后返回最终结果 CID 或取消状态。                      | 浏览器伪 Agent Host 内渲染的 MCP App View 直接调用标准 `checkpoint` / `finish` / `cancel` MCP 工具；CLI 等待会话结束后输出最终 Bundle CID（Finish）或非提交退出（Cancel / `Ctrl+C`），原格式保存与退出语义**完全不变**。    | 生命周期与结果语义零回归。                                                                  |
| **内置命令 `ipab explore` / `ipab console`** | 依赖 `swarm-explorer` / `system-console` 自带的第二套 Web UI。                                          | 同步切到纯 MCP App + Daemon 本地浏览器伪 Agent Host，终端运行后同样自动在浏览器中呈现完整的 Explorer / Console 界面。                                                                                                       | 命令用法不变，底层双轨彻底消除。                                                            |
