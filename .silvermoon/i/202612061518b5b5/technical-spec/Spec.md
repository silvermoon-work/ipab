# 核心设计：`@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）

> 所属 Idea：`202612061518b5b5`（`open-sdk-mcp-apps`），总追踪 Idea：`202612061518501a`（`ga-release-roadmap`
> / M2）。
> 与同目录
> [Supplemental.md](./Supplemental.md)（补充设计，回应问题 7–9）配套使用。

## 用户关注的问题（调研结果与技术方案）

### 问题 1：`@ipab/open-sdk` 全新 MCP Apps 优先 API / 子路径设计与依赖选型

#### 1.1 依赖与版本核查结论

仓库 `pnpm-workspace.yaml` 当前启用 `strictPeerDependencies: true`，并固定：

- `@modelcontextprotocol/sdk`: `1.32.2`
- `zod`: `4.6.7`

对官方 `@modelcontextprotocol/ext-apps` 的版本兼容性核查如下：

- `@modelcontextprotocol/ext-apps@2.x` 的 peer 依赖为
  `@modelcontextprotocol/client` / `@modelcontextprotocol/core`
  `^2.0.0`，与当前仓库的 `@modelcontextprotocol/sdk@1.32.2`
  **不兼容**，无法在不升级整套 MCP SDK 2.x 的情况下引入。
- `@modelcontextprotocol/ext-apps@1.7.5` 的 peer 依赖为
  `@modelcontextprotocol/sdk ^1.29.0` 与
  `zod ^3.25.0 || ^4.0.0`，协议版本同为稳定版
  `2026-01-26`，虽然可满足 peer 约束，但会将服务端与客户端辅助代码、额外传递类型和未使用的宿主逻辑一并引入
  `@ipab/open-sdk`。

| 维度             | 方案 A：零额外运行时依赖的规范兼容层（推荐）                                                             | 方案 B：直接依赖 `@modelcontextprotocol/ext-apps@1.7.5` |
| ---------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Peer 兼容性      | 仅依赖现有 `@modelcontextprotocol/sdk@1.32.2` 与 `zod@4.6.7`，零 peer 冲突风险                           | 需锁定 `1.7.5` 避开 `2.x` 破坏性 peer 变更              |
| 服务端协议层     | 直接基于 `@modelcontextprotocol/sdk` 标准 `registerResource` / `registerTool` API 与精确 `_meta.ui` 契约 | 仅薄封装同名字段，额外价值有限                          |
| 浏览器 iframe 侧 | 自包含 `postMessage` JSON-RPC 2.0 视图客户端（约 150 行类型安全代码），无 Node 依赖，单文件打包极小      | 打包体积更大，且受上游内部实现与模块解析影响            |
| 覆盖率与质量门禁 | 全部代码可控，易于通过 `jsdom` 达到 90% 四项覆盖率门禁及 `publint --strict`                              | 需适配外部封装行为，边缘错误处理可控性较弱              |
| 协议演进         | 严格对齐稳定版 `2026-01-26`，并由自动化测试和官方 `basic-host` 交叉验证                                  | 跟随 `1.x` 维护分支，新特性可能仅合入 `2.x`             |

**最终决策**：采用 **方案 A**。`@ipab/open-sdk` 运行时不引入
`@modelcontextprotocol/ext-apps`
依赖；服务端与浏览器视图客户端均以零额外重依赖方式严格实现 MCP Apps 稳定版协议
`2026-01-26`。`@modelcontextprotocol/ext-apps` 的 `basic-host`
仅作为本地/开发期参考宿主用于协议互操作验证。

#### 1.2 同包零破坏导出布局

在 `packages/open-sdk/package.json` 中保留根入口 `.` 与 `./package.json`
原样不变，新增两个专用子路径导出：

```json
{
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    },
    "./mcp-apps": {
      "types": "./dist/mcp-apps/index.d.ts",
      "import": "./dist/mcp-apps/index.js"
    },
    "./mcp-apps/view": {
      "types": "./dist/mcp-apps/view.d.ts",
      "import": "./dist/mcp-apps/view.js"
    },
    "./package.json": "./package.json"
  }
}
```

- **根入口
  `@ipab/open-sdk`**：所有既有导出（`runOpenApp`、`startOpenApp`、`defineEditor`、`defineFormat`、`defineAction`、`defineOpenApp`、`createOpenSession`、`createHostStorage`、`supportedTypes`
  等）及其行为完全不变，老应用零改动兼容。
- **Node 服务端入口 `@ipab/open-sdk/mcp-apps`**：面向 MCP
  Apps 优先的声明式服务端 API，复用同一套 `OpenSession` / `OpenFormat` /
  `OpenAction`。
- **浏览器 iframe 入口
  `@ipab/open-sdk/mcp-apps/view`**：纯浏览器环境模块（禁止导入任何 `node:*`
  模块），供打包进 `ui://` 单文件 HTML 的视图脚本使用，通过
  `tsconfig.build.json` 一并编译输出 `.js` / `.d.ts` / `.map` 并通过
  `publint --strict` 校验。

#### 1.3 `@ipab/open-sdk/mcp-apps` 服务端 API 设计

核心类型与函数设计如下（复用 `OpenSession` / `OpenAppDefinition`）：

```ts
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;

export type McpAppVisibility = "model" | "app";

export interface McpAppCsp {
  readonly connectDomains?: readonly string[];
  readonly resourceDomains?: readonly string[];
  readonly frameDomains?: readonly string[];
  readonly baseUriDomains?: readonly string[];
}

export type ReadAppAsset = (
  path: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<Uint8Array>;

export interface McpAppViewRenderContext {
  /** 基于 OpenHostContext.readFile(context.appCid, path, options) 封装的受限读取器（校验 safePath、上限 2 MiB、支持 AbortSignal） */
  readonly readAppAsset?: ReadAppAsset;
  readonly signal?: AbortSignal;
}

export interface McpAppViewDefinition<Model = unknown> {
  /** 如 "ui://ipab-open-note/editor" */
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  readonly csp?: McpAppCsp;
  readonly prefersBorder?: boolean;
  /**
   * 返回单文件内联 HTML 字符串，支持两种合法来源：
   * (a) 构建期内联导入/字符串常量（零运行时 I/O）；
   * (b) 通过 SDK 注入的受限 context.readAppAsset(path) 读取 App Bundle 资源。
   */
  readonly renderHtml: (
    session: OpenSession<Model>,
    context: McpAppViewRenderContext,
  ) => string | Promise<string>;
}

export interface McpAppToolBinding<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema?: z.ZodType;
  readonly visibility?: readonly McpAppVisibility[];
  /** 绑定后会在 _meta.ui.resourceUri 与 _meta["ui/resourceUri"] 同时声明 */
  readonly viewUri?: `ui://${string}`;
  readonly annotations?: ToolAnnotations;
  readonly handler: (
    input: unknown,
    context: {
      readonly session: OpenSession<Model, Actions>;
      readonly signal?: AbortSignal;
    },
  ) => Promise<McpAppToolResult> | McpAppToolResult;
}

export interface McpAppDefinition<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
> {
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly views: readonly McpAppViewDefinition<Model>[];
  readonly tools: readonly McpAppToolBinding<Model, Actions>[];
  /** 是否自动注册标准 session_state / checkpoint / finish / cancel 生命周期工具 */
  readonly lifecycleTools?: {
    readonly stateToolName?: string; // 默认 "session_state"
    readonly exposeWriteLifecycle?: boolean; // 默认 !session.readOnly
  };
  /** 可选额外只读数据资源（如 ipab://bundle/<cid>/metadata） */
  readonly resources?: (
    server: McpServer,
    session: OpenSession<Model, Actions>,
  ) => void;
}
```

提供三个高层工厂函数：

1. `defineMcpApp(definition)`：校验 `resourceUri` 必须以 `ui://`
   开头、无重复 view/tool 名称、工具引用的 `viewUri`
   必须已声明，返回冻结定义对象。
2. `createMcpAppServer(definition, session, options?)`：创建并配置官方
   `McpServer`，自动注册所有 `ui://`
   资源、业务工具与标准受控生命周期工具，并在 `initialize`
   层提供标准能力声明及辅助检测函数（供有状态直连场景与诊断日志使用，不作为 stateless
   工具 handler 的分支前提）；可直接作为
   `defineEditor({ mcp: (session) => createMcpAppServer(appUi, session) })` 或
   `runOpenApp({ mcp })` 的工厂函数。
3. `runMcpApp(options)`：薄封装 `runOpenApp`，以 MCP Apps 为优先接口自动注入
   `mcp: (session) => createMcpAppServer(options.mcpApp, session, { readAppAsset })`，并保留可选
   `web` 参数支持独立浏览器访问。其中 `OpenHostContext` 提供的是
   `readFile(rootCid, path, options)`（不存在 `ipab.readResource`），SDK 基于
   `context.readFile(context.appCid, path, options)` 与 `readOpenFile`
   封装受限的
   `readAppAsset(path, options?)`（校验 `safePath`、单文件上限 `2 MiB`、支持
   `AbortSignal`）注入到 `mcpApp` 工厂，同时 `renderHtml`
   也支持直接使用构建期内联导入/字符串常量（最简单、零运行时 I/O）。

所有业务读写仍通过 `session.invoke(actionName, input, signal)` 进入
`OpenSession` 唯一的串行执行队列与 Zod 模型校验，保证 Web
UI、普通 MCP 工具与 MCP Apps 视图共享同一份状态机与 revision 计数器。

---

### 问题 2：MCP Apps 协议契约落地与回退机制

#### 2.1 `ui://` 资源声明与读取

- **URI 规范**：统一采用 `ui://<app-slug>/<view-id>`（例如
  `ui://ipab-open-note/editor`、`ui://ipab-testcase-viewer/viewer`），不包含动态密钥或宿主机路径。
- **注册方式**：通过 `@modelcontextprotocol/sdk` 的
  `server.registerResource(view.name, view.resourceUri, { mimeType: MCP_APPS_MIME_TYPE, description: view.description }, handler)`
  注册。
- **读取返回结构**：
  ```ts
  {
    contents: [
      {
        uri: view.resourceUri,
        mimeType: "text/html;profile=mcp-app",
        text: html,
        _meta: {
          ui: {
            csp: normalizeCsp(view.csp),
            prefersBorder: view.prefersBorder ?? true,
          },
        },
      },
    ],
  }
  ```

#### 2.2 工具元数据与可见性控制

- **独立序列化与双键兼容**：`_meta.ui.visibility` 必须**独立于** `resourceUri`
  序列化——即使工具未绑定 `viewUri`（如
  `session_state`），只要声明了 `visibility`，仍独立输出
  `_meta: { ui: { visibility: ["app"] } }`；对于绑定了 `viewUri` 的工具，在
  `registerTool` 的 `_meta` 中**同时**写入新标准结构与兼容旧键：
  ```ts
  // 当 tool.viewUri 或 tool.visibility 任一存在时构造 _meta
  const uiMeta = {
    ...(tool.viewUri ? { resourceUri: tool.viewUri } : {}),
    ...(tool.visibility ? { visibility: [...tool.visibility] } : {}),
  };
  const _meta =
    Object.keys(uiMeta).length > 0
      ? {
          ui: uiMeta,
          ...(tool.viewUri ? { "ui/resourceUri": tool.viewUri } : {}),
        }
      : undefined;
  ```
- **可见性分级**：
  - `visibility: ["model", "app"]`：面向 Agent 与 UI 共享的工具（如主展示入口工具
    `show_note` / `show_testcase`、业务读写工具 `read_entry` / `update_note`）。
  - `visibility: ["app"]`：仅供嵌入 iframe 通过 `tools/call`
    调用的内部轮询/状态同步工具（如
    `session_state`，不绑定 `resourceUri`，但独立输出
    `_meta: { ui: { visibility: ["app"] } }`），防止无关底层轮询工具干扰模型决策。
- **标准生命周期工具的受控映射**：
  - `session_state`（默认 `visibility: ["app"]`，`readOnlyHint: true`）：返回
    `{ model, revision, readOnly, status, bundle: { cid, typeCid, title, description, entry } }`，用于 UI 初始化补全与动态刷新。
  - `checkpoint` / `finish` / `cancel`：仅在 `!session.readOnly`
    且显式启用写生命周期时注册 `checkpoint` 与 `finish`；只读 Session（无
    `format.save` 或
    `readOnly: true`）**不注册**写生命周期工具，并在内部任何写尝试时返回
    `isError: true` 拒绝写入。

#### 2.3 Stateless 服务端能力协商与无损回退

- **Stateless 约束（不依赖 `getClientCapabilities()`）**：`startOpenApp` 采用
  stateless Streamable HTTP，每个 POST 请求都会创建新的 `McpServer` 实例，因此
  `tools/call` 对应的 `McpServer` 实例不会收到 `initialize`。工具 handler
  **不得依赖**实例级 `server.server.getClientCapabilities()` 状态做分支判断。
- **静态声明与无损纯文本/结构化回退**：
  - 所有绑定 UI 的工具始终在 `tools/list` 静态声明 `_meta.ui`（与
    `_meta["ui/resourceUri"]`），且每个模型可见工具在每次调用结果中都**始终**返回可读、完整、信息自足的纯文本
    `content: [{ type: "text", text }]` 与
    `structuredContent`（包含核心模型内容或摘要、当前 `revision`、`readOnly`
    标志、`bundleCid` 及可用后续操作提示）。
  - 支持 MCP Apps 的 Host 按 `_meta.ui.resourceUri` 自动加载并渲染
    UI；不支持 MCP Apps 的普通 MCP 客户端自动忽略 `_meta.ui`，直接使用
    `content` / `structuredContent` 完成所有浏览与编辑操作。
  - 在 `initialize` 层保留标准能力声明及辅助检测/日志工具函数（校验规范必需字段
    `extensions["io.modelcontextprotocol/ui"].mimeTypes` 是否包含
    `"text/html;profile=mcp-app"`），用于有状态直连场景或诊断日志，不作为
    stateless 工具 handler 的分支前提。
  - 独立 Web UI（`web` 接口）与 `OpenDescriptor.interfaces.web.url`
    保持并行可用，不因 MCP Apps 引入而削弱。

---

### 问题 3：人机双向协作闭环机制（上下文共振与动态刷新）

#### 3.1 浏览器侧 `@ipab/open-sdk/mcp-apps/view` 轻量协议客户端

客户端封装 `window.parent.postMessage` 的 JSON-RPC
2.0 通信（约 150 行 TypeScript，零外部依赖）：

1. **握手流程**：
   - 视图挂载后立即发送请求 `ui/initialize`：
     ```json
     {
       "jsonrpc": "2.0",
       "id": 1,
       "method": "ui/initialize",
       "params": {
         "protocolVersion": "2026-01-26",
         "appInfo": { "name": "...", "version": "..." },
         "appCapabilities": {}
       }
     }
     ```
   - 收到 Host 响应（含 `hostContext`：主题、样式变量、显示模式等）后，发送通知
     `ui/notifications/initialized`。
2. **宿主通知监听**：
   - `ui/notifications/tool-input`：接收触发本次视图的工具入参；
   - `ui/notifications/tool-result`：接收触发本次视图的初始工具结果（可用于首屏瞬时渲染，避免等待首次轮询）；
   - `ui/notifications/host-context-changed`：响应宿主深浅色主题或布局变化；
   - `ui/resource-teardown`：宿主即将销毁视图时触发，客户端立即停止所有定时器、取消未完成请求、解绑
     `message` 监听器并响应 teardown 确认。
3. **视图主动调用能力与工具名映射**：
   - **初始化工具名映射读取**：客户端初始化时查找 HTML 中可选的只读配置标签
     `<script id="ipab-mcp-app-config" type="application/json">{"toolMap":{"session_state":"s1__session_state",...}}</script>`（由
     `ipab mcp` 桥接器在转发 `resources/read` 时注入；直连 Open App
     不存在该标签时默认使用恒等映射 `logicalName -> logicalName`）。
   - `callTool(logicalName, args)`：自动通过 `toolMap` 将逻辑工具名（如
     `session_state`、`update_note`）解析为实际工具名（桥接后为
     `s1__session_state`、`s1__update_note`）再发送 `tools/call` 请求到
     Host，由 Host 代理至当前 MCP Server；
   - `updateModelContext(update)`：严格作为 JSON-RPC **请求**发送
     `ui/update-model-context`（携带唯一 `id`，等待宿主响应并处理返回错误），向
     Agent 同步用户当前关注区域；
   - `sendMessage(text)`：可选封装
     `ui/message`，供视图提供快捷协作按钮（宿主不支持时静默降级）。

#### 3.2 Agent → Human 动态刷新与原子并发冲突保护

根据 MCP Apps 规范与 VS Code 宿主实现，Agent 后续调用其他工具（如
`update_note`）时，Host **不会**自动将新的 `ui/notifications/tool-result`
推送到之前已渲染的 UI 面板。因此采用“受控拉取 + 事件驱动即时同步 + 服务端原子
`expectedRevision` 校验”模型：

1. **状态拉取源**：UI 使用逻辑工具名调用
   `client.callTool("session_state", {})`（桥接模式下由客户端自动映射为
   `<sessionId>__session_state`）读取权威快照
   `{ model, revision, readOnly, status, bundle }`。
2. **三重触发机制**：
   - **定时轮询**：默认每 `1500ms` 拉取一次；监听
     `document.visibilitychange`，面板隐藏时暂停轮询，重新可见时立即拉取；存在在途请求时不重叠发包；
   - **显式刷新**：UI 提供“刷新”按钮触发即时拉取；
   - **写后即同步**：UI 自身调用写工具（如
     `update_note`）成功后，直接以返回的原子 `{ model, revision }`
     快照更新本地状态并刷新视图。
3. **服务端原子 `expectedRevision` 与前端冲突保护（消除并发写入丢失更新）**：
   - 在 `open-note` 写操作（如 `update_note`）中支持可选 `expectedRevision` 与
     `force` 字段，在 `OpenSession` 串行队列内原子比对当前 `revision`：
     - 若
       `expectedRevision !== undefined && !force && expectedRevision !== currentRevision`，服务端拒绝覆盖并返回结构化冲突响应（包含当前最新
       `model` 与 `revision`），彻底消除轮询间隔内 UI Apply 与 Agent
       并发写入导致的丢失更新；
     - 写入成功时返回原子 `{ model, revision }` 快照。
   - **UI 侧冲突交互（增强 `NoteDraft`）**：
     - UI 点击 Apply 时**始终**携带当前本地基线 `expectedRevision`（不传
       `force`）；
     - 无论是在定时轮询时发现
       `dirty === true && remoteRevision > localRevision`，还是在
       Apply 提交时收到服务端结构化冲突响应，**绝不**静默覆盖用户输入或远端变更；
     - 将状态置为 `conflict = true`，缓存远端最新 `remoteValue` 与
       `remoteRevision`，在 UI 顶部展示非阻塞冲突提示条（展示远端版本号及变更摘要），并提供两个明确操作：
       - **保留本地并强制应用**：仅在用户显式点击确认后，携带
         `force: true` 调用 `update_note` 提交新 revision，成功后以返回的原子
         `{ model, revision }` 清除 `dirty` 与 `conflict`；
       - **放弃本地并重新加载**：调用
         `accept(remoteValue, remoteRevision)`，放弃未提交草稿并同步至远端最新内容。

#### 3.3 Human → Agent 上下文共振

用户在嵌入 UI 中点击或选中某个业务区块时（例如 `open-note`
中的 Markdown 标题/段落/代码块，`testcase-viewer`
中的拓扑节点/执行步骤/断言行），视图调用 `client.updateModelContext(...)`
发送结构化文本上下文：

```ts
await client.updateModelContext({
  content: [
    {
      type: "text",
      text: [
        `[IPAB Focus Context]`,
        `app: ${appName}`,
        `bundleCid: ${bundleCid}`,
        `revision: ${revision}`,
        `readOnly: ${readOnly}`,
        `selectionId: ${block.id}`,
        `selectionKind: ${block.kind}`,
        `selectionLabel: ${block.label}`,
        `excerpt:\n${block.excerpt}`,
      ].join("\n"),
    },
  ],
});
```

- 选区变更做轻度防抖（如 `150ms`）并做同值去重，避免连续点击刷屏上下文；
- 取消选中时发送清空或“全局视图”摘要，确保 Agent 对话始终与用户视觉焦点保持一致。

---

### 问题 4：对话内直接打开 IPAB Bundle 的固定发现与 CLI 桥接架构（`ipab mcp`）

#### 4.1 固定入口与配置形态

在 `apps/cli` 中新增子命令 `ipab mcp`（支持继承现有全局选项
`--swarm`、`--state-dir` 等），作为固定 stdio MCP 服务入口。用户只需在 VS
Code（`.vscode/mcp.json`）或其他支持 stdio MCP 的宿主配置一次：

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

无需为不同 Bundle 修改配置，也无需手工复制随机回环端口。

#### 4.2 桥接拓扑与核心元工具

`ipab mcp` 进程同时扮演两种角色：

- **上游（面向 Agent Host）**：基于 `@modelcontextprotocol/sdk` 的 `Server` +
  `StdioServerTransport` 运行在 stdio 上，声明能力
  `tools: { listChanged: true }` 与 `resources: { listChanged: true }`。
- **下游（面向每个打开的 Open App）**：为每个打开的会话维护一个受管子进程 +
  `@modelcontextprotocol/sdk` 的 `Client` +
  `StreamableHTTPClientTransport`（连接子进程暴露的临时
  `http://127.0.0.1:<port>/mcp`）。

桥接器始终暴露三个固定元工具：

1. **`ipab_open`**：
   - 入参：`{ target: string, swarm?: string, refresh?: boolean, openBrowser?: boolean }`（`openBrowser`
     默认 `false`，自动向子进程附加 `--no-open` 避免弹出外部浏览器）。
   - 执行流程与受管并发状态机：
     - 复用 `apps/cli/src/cli-daemon.ts` 现有的
       `openCliClient`、`resolveLocalPathIfPresent`、`parseNameReference`、`resolveSwarmFromList`
       与 `client.runs.prepare({ origin: "open", ... })`；
     - 从 `apps/cli/src/cli-daemon.ts` 抽出通用受管运行器（如
       `startManagedPreparedApp`），返回
       `{ ready: Promise<OpenDescriptor>, exited: Promise<RunExit>, close(): Promise<void> }`；
     - **启动前原子预留并发槽位**：槽位上限为 `8`（同时计入 `starting` 与
       `active` 状态），超出上限则立即拒绝新开请求；
     - **并行握手与 IPC 转发**：子进程启动后立即并行启动 IPC 转发循环（复用
       `client.runs.ipc`）与 `stdout` 首行 `OpenDescriptor` 读取（`stderr`
       及首行后的 `stdout` 统一转发至桥接 `process.stderr`）；
     - 校验 `OpenDescriptor.interfaces.mcp.url`，建立下游 Streamable HTTP MCP
       Client（透传上游 Host 的 `extensions["io.modelcontextprotocol/ui"]`
       能力，含必需字段 `mimeTypes`），拉取下游 `tools/list` 与
       `resources/list`，将槽位状态从 `starting` 转为 `active` 并注册会话路由；
     - **统一 exactly-once 收尾**：无论启动失败、显式关闭还是子进程异常退出，均通过统一的幂等收尾逻辑执行一次：drain
       IPC、调用
       `client.runs.finish`、释放并发槽位、撤销工具/资源路由并向上游发送
       `notifications/tools/list_changed` 与
       `notifications/resources/list_changed`。
2. **`ipab_list_sessions`**：
   - 返回当前受管活跃会话列表：`sessionId`、`target`、`bundleCid`、`appCid`、`webUrl`、`status`、`openedAt`、已映射的展示工具名与只读状态。
3. **`ipab_close_session`**：
   - 入参：`{ sessionId: string, mode?: "close" | "cancel" }`；优雅关闭指定受管子进程并触发统一收尾流程。

#### 4.3 多会话路由、工具名注入与隔离边界

为支持同一对话内同时打开多个 Bundle（如同时打开一个 Note 和一个 Test
Case），桥接器为每个会话分配单调递增且进程内不复用的确定性短 ID（`s1`、`s2`、…）：

- **工具名映射**：`<sessionId>__<downstreamToolName>`（例如
  `s1__show_note`、`s1__update_note`、`s1__session_state`）。透传原始
  `description`、`inputSchema`、`outputSchema`、`annotations` 与 `_meta`。
- **UI 资源 URI 映射**：将下游 `ui://<rest>`（如 `ui://<host>/<path>`）重写为
  `ui://<sessionId>--<rest>`（保持标准 `ui://` scheme，不破坏 Host 对 `ui://`
  的识别），同步更新所有映射工具的 `_meta.ui.resourceUri` 与
  `_meta["ui/resourceUri"]`。
- **数据资源 URI 映射**：非 `ui://` 资源（如
  `ipab://bundle/<cid>/metadata`）按会话表索引转发，若多个会话打开同一 CID 则按最近活跃或显式前缀路由。
- **请求转发、`resources/read` 双向 URI 改写与 `toolMap` 注入**：
  - 上游收到 `tools/call` 时，按前缀解析
    `sessionId`；**若对应会话已关闭或不存在，桥接器立即返回错误**，避免跨旧会话误路由；有效会话则还原原始工具名转发给对应下游
    Client 并将结果原样返回；
  - 上游收到 `resources/read` 时，解析请求 URI `ui://<sessionId>--<rest>`
    （已关闭或未知会话立即返回错误），将请求 URI 还原为下游 `ui://<rest>`
    转发；收到下游响应后，**必须将 `contents[].uri` 反向改写为上游请求 URI
    `ui://<sessionId>--<rest>`**，保留
    `mimeType`（`text/html;profile=mcp-app`）与
    `_meta.ui.csp`；
  - 当响应内容为 HTML（`text/html;profile=mcp-app`）时，桥接器向 HTML 注入本会话的只读工具名映射配置（例如
    `<script id="ipab-mcp-app-config" type="application/json">{"toolMap":{"session_state":"s1__session_state",...}}</script>`，对 JSON 内容做安全转义防止闭合
    `</script` 标签）；直连
    Open App 时不存在该标签，`@ipab/open-sdk/mcp-apps/view` 默认恒等映射。
- **多会话边界与隔离声明**：
  - 在单个上游 stdio MCP 连接上，`visibility: ["app"]` 是 **connection 级**而非
    **session 级**，MCP 协议层本身不按 iframe 实例隔离不同会话的工具可见性；
  - M2 采用“每会话命名空间前缀 + 仅向各视图注入本会话
    `toolMap`”的软隔离方案，符合本地单用户信任边界；同时桥接器严格校验已关闭会话前缀并立即返回错误，防止跨旧会话误路由。
- **动态变更通知**：会话就绪或退出时，桥接器立即向上游发送
  `notifications/tools/list_changed` 与 `notifications/resources/list_changed`。

#### 4.4 触发 `ui://` 渲染的两步交互流程

由于 MCP Apps 规范要求 Host 根据 `tools/list` 中工具的静态
`_meta.ui.resourceUri` 决定是否渲染 UI 面板，而 `ipab_open`
在调用前尚未确定目标 Bundle 对应的 App 类型，强行在 `ipab_open`
上绑定“固定壳 iframe（`ui://ipab-bridge/shell`）”会导致 CSP 合并冲突、二次嵌套与跨 App 资源隔离问题。

因此采用**依赖宿主动态刷新（`notifications/tools/list_changed`）支持的标准两步最佳实践路径**：

1. 用户在对话中说“帮我打开某个 Note / Test Case” → Agent 调用
   `ipab_open({ target })`；
2. 桥接器启动 Open App、连接临时 `/mcp`、注册带静态 `_meta.ui.resourceUri`
   的下游入口工具（如 `s1__show_note`），发送 `notifications/tools/list_changed`
   与 `notifications/resources/list_changed`，并在 `ipab_open` 结果中明确返回：
   ```json
   {
     "sessionId": "s1",
     "bundleCid": "bafy...",
     "viewTool": "s1__show_note",
     "resourceUri": "ui://s1--ipab-open-note/editor",
     "webUrl": "http://127.0.0.1:xxxx/",
     "nextStep": "Call tool s1__show_note to render the interactive MCP App view in chat."
   }
   ```
3. Agent 随后调用 `s1__show_note({})` → Host 命中该工具的
   `_meta.ui.resourceUri`，通过 `resources/read` 拉取
   `ui://s1--ipab-open-note/editor`（桥接器反向改写 `contents[].uri` 并注入
   `s1` 的 `toolMap`）并在对话流中渲染嵌入视图；后续视图内调用逻辑名
   `session_state` / `update_note` 经 `toolMap` 自动解析为
   `s1__session_state` / `s1__update_note` 完成闭环交互。
4. **宿主动态刷新回退与验证标准**：当宿主不支持在同一对话轮次内动态刷新工具列表时，可通过下一轮显式再次调用已注册的入口工具（如
   `s1__show_note`）触发渲染，或直接打开返回的独立 Web
   URL（`webUrl`）回退；本路径的端到端可用性以官方
   `basic-host` 与 VS Code 实测作为验证标准。

---

### 问题 5：生命周期解耦与安全信任边界声明

#### 5.1 生命周期解耦语义

严格区分“UI 展示层”与“IPAB Open Session 事务层”：

| 事件 / 操作                                      | 对 UI 面板的影响        | 对 Open Session 的影响          | 对 IPAB Bundle / Run 结果的影响                                  |
| ------------------------------------------------ | ----------------------- | ------------------------------- | ---------------------------------------------------------------- |
| 宿主关闭嵌入 UI（`ui/resource-teardown`）        | 销毁 iframe、停止轮询   | **无影响**，Session 保持 `open` | **不触发 Finish**，不提交结果，不丢弃已有 Checkpoint             |
| 显式调用 `checkpoint`                            | 展示新 Checkpoint CID   | 维持 `open`，可继续编辑         | 保存不可变中间 Bundle CID 并保留至进程退出                       |
| 显式调用 `finish`（需用户显式确认）              | 展示最终 CID 与已结束态 | 转为 `finishing` → `finished`   | 保存最终 Bundle CID 并提交为 Run 权威结果，随后优雅 drain 并退出 |
| 显式调用 `cancel` / `ipab_close_session(cancel)` | 展示已取消态            | 转为 `cancelled`                | 调用 `cancelOpenSession()`，**不提交最终结果**                   |
| 进程异常退出 / 宿主断连                          | 断开                    | 映射为 `closed` / `cancelled`   | **永不隐式触发 Finish**                                          |

#### 5.2 iframe CSP / Sandbox 与宿主机信任边界

- **最小权限 CSP 默认值**：`createMcpAppServer` 默认为所有 `ui://`
  资源生成离线自包含 CSP：
  ```json
  {
    "connectDomains": [],
    "resourceDomains": [],
    "frameDomains": [],
    "baseUriDomains": []
  }
  ```
  因为所有前端脚本与样式均内联打包在单文件 HTML 中，视图无需任何外链网络请求或本地 HTTP 回连，所有数据读写一律经由 Host
  `postMessage` → `tools/call` 管道受控转发。
- **Sandbox 与信任边界声明**：
  - Host 对 `ui://` 视图施加标准 iframe sandbox（如 `allow-scripts`，不含
    `allow-same-origin`），仅用于隔离前端渲染层与 Host 宿主界面；
  - **显式声明**：MCP Apps iframe 沙箱**不改变** IPAB Node
    App 进程在宿主机上的执行信任边界。Node
    App 仍运行在用户本机进程上下文中，IPAB 仍非应用执行沙箱，打开来源不明的 App
    Bundle 仍需遵守既有 IPAB 宿主机安全边界。

---

### 问题 6：双验证样例的接入与改造方案

#### 6.1 `bundles/open-note`（读写闭环）

1. **保持既有兼容**：
   - 完整保留 `noteV1` / `noteV2` 双格式、`noteSchema`、`noteWeb` 独立 Web
     UI 及现有 `src/main.ts` 入口。
2. **新增共享 Markdown 分块与增强冲突状态机**：
   - 新增 `src/markdown-blocks.ts`：将 Note 的 `title` 与 `text`
     确定性切分为带稳定 `id`（如
     `title`、`block-0`、`block-1`）、`kind`（`title` / `heading` / `paragraph`
     / `code` / `list`）、`label` 与 `excerpt` 的结构块数组，供 MCP
     Apps 视图与独立 Web UI 共用；
   - 增强 `src/browser-state.ts` 中的 `NoteDraft`：补充
     `remoteValue`、`remoteRevision`
     与冲突解决辅助方法（`resolveKeepLocal()`、`resolveAcceptRemote()`），保持既有
     `edit` / `receive` / `accept` 语义向后兼容。
3. **升级 `src/note.ts` 接入 `@ipab/open-sdk/mcp-apps`**：
   - 通过 `defineMcpApp` + `createMcpAppServer` 声明
     `ui://ipab-open-note/editor` 资源（通过构建期内联常量或 SDK 注入的受限
     `readAppAsset("resources/mcp/editor.html")` 读取预构建单文件 HTML）；
   - 注册工具：
     - `show_note`（`visibility: ["model", "app"]`，绑定
       `ui://ipab-open-note/editor`，返回当前标题、revision、分块摘要与全文纯文本回退）；
     - `read_entry`（`visibility: ["model", "app"]`，只读，返回 `noteSchema`）；
     - `update_note`（`visibility: ["model", "app"]`，写入，支持可选
       `expectedRevision` 与 `force` 字段，在 `OpenSession`
       串行队列内原子比对当前
       `revision`：若
       `expectedRevision !== undefined && !force && expectedRevision !== currentRevision`，拒绝覆盖并返回含最新
       `model` 与 `revision` 的结构化冲突响应；成功时返回原子
       `{ model, revision }`
       快照）；
     - `session_state`（`visibility: ["app"]`，不绑定 `resourceUri` 但独立输出
       `_meta: { ui: { visibility: ["app"] } }`，返回
       `{ model, revision, readOnly, status, bundle }` 供 UI 轮询）；
     - `checkpoint` / `finish` / `cancel`（受控生命周期工具）。
4. **新增 MCP Apps 视图入口 `src/mcp-view.ts`**：
   - 使用 `@ipab/open-sdk/mcp-apps/view` 完成握手、主题适配与 `toolMap` 映射；
   - 展示分块预览列表（点击任意块高亮并调用 `updateModelContext`
     触发上下文共振）、标题/正文编辑表单与 Apply 按钮（Apply 始终携带当前基线
     `expectedRevision`，收到冲突响应或轮询发现远端新版本时展示冲突条，仅在用户确认“保留本地并强制应用”时传
     `force: true`）、定时轮询与手动刷新、以及显式 Checkpoint / Finish / Cancel
     操作栏。

#### 6.2 `bundles/testcase-viewer`（只读闭环）

1. **接入 `@ipab/open-sdk` 只读 Format + `@ipab/open-sdk/mcp-apps`**：
   - 新增 `src/server/app.ts`：使用 `defineModel` + `defineFormat`（**不提供
     `save`**，使 `session.readOnly === true`）加载 `testcaseType`
     Bundle，复用现有 `prepareCase` 逻辑解析 `testcase` 与 `assertionSource`；
   - 使用 `defineMcpApp` + `createMcpAppServer` 声明
     `ui://ipab-testcase-viewer/viewer` 资源（通过构建期内联常量或 SDK 注入的
     `readAppAsset("resources/mcp/viewer.html")` 提供），注册只读工具：
     - `show_testcase`（`visibility: ["model", "app"]`，绑定
       `ui://ipab-testcase-viewer/viewer`，返回测试用例名称、拓扑节点、步骤数、断言摘要的纯文本与
       `structuredContent` 回退）；
     - `read_testcase`（`visibility: ["model", "app"]`，只读，返回完整
       `CaseViewData`）；
     - `session_state`（`visibility: ["app"]`，独立输出
       `_meta: { ui: { visibility: ["app"] } }`，返回
       `{ model, revision, readOnly: true, status, bundle }`）；
   - **明确拒绝写入**：`defineEditor` 中无任何 `kind: "write"`
     action，`lifecycleTools.exposeWriteLifecycle: false` 不暴露 `checkpoint` /
     `finish`，任何写操作在 `OpenSession` 层即被拒绝。
2. **保留 `--folder` 兼容性与 CID 分支独立 Web 渲染适配**：
   - 在 `src/server/main.ts` 中区分两种调用形态：
     - 传入 `--folder PATH` 或本地非 CID 目录时，继续走原有
       `runBundleViewer`（`bundle-viewer-sdk`）路径，零破坏本地目录预览；
     - 通过 `ipab open <BUNDLE_CID>`（标准 CID 入参）启动并走 `runOpenApp` /
       `runMcpApp` 时，**不假定** `bundle-viewer-sdk` 的 hydration DOM
       节点自动存在，而是通过共享 `CaseViewer` React 组件提供专用的轻量 SSR +
       初始数据注入 + 独立 Web 入口适配（与 MCP Apps 视图共享
       `CaseViewer`），从而同时提供稳定的独立
       `web` 接口与 `mcp` MCP Apps 接口。
3. **增强交互与上下文共振**：
   - 复用 `src/shared/viewer.tsx` 的核心 `CaseViewer` React 展示组件，增加可选
     `onSelectRegion(region)`
     回调（支持选中拓扑节点、执行步骤或断言区域并高亮）；
   - 新增 `src/web/mcp-view.tsx` 入口，接入 `@ipab/open-sdk/mcp-apps/view`，在
     `onSelectRegion` 触发时调用 `updateModelContext`
     上报所选拓扑/步骤/断言上下文，并在界面显式标示“只读查看模式”。
