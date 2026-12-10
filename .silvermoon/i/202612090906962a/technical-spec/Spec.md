# 核心设计：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

> **状态**：已对齐 Phase 1（`202612090906ae07`，`af4d426` /
> `09d76ed`）最终契约与已确认边界，进入 Phase 2 实施基线。
>
> **所属总追踪 Idea**：`202612090608be75`；**前置依赖**：`202612090906ae07`（Phase
> 1，已完成并验收）；**关联既有 Idea**：`202612061518b5b5`、`202612071003a689`；**后续阶段**：`2026120909067f73`（Phase
> 3）。
>
> 本文系统回答[调研范围](../research-scope/Spec.md)中已确认的全部
> **4 项**用户关注问题，并在第五节明确 `@ipab/mcp-apps-sdk`
> 的包边界、开发者体验与 Phase 2 落地路径。规范基准为官方
> [MCP Apps 稳定规范 `2026-01-26`](https://github.com/modelcontextprotocol/ext-apps/blob/87bcdc8cb626d214917f7485595169d1540db61d/specification/2026-01-26/apps.mdx)
> 与 Phase 1 落地的 `@ipab/app-sdk`。补充说明见
> [Supplemental.md](./Supplemental.md)。

---

## 一、架构全景：执行方、通讯关系与核心原则

### 1.1 核心执行方（Actors）与统一术语

本文聚焦**人、Agent 与 IPAB App 通过 MCP / MCP Apps 协作**的主链路，涉及
**6 个核心执行方**。全文统一使用下表中的英文术语：

| #   | 统一术语          | 中文简称        | 数量与生命周期                                  | 对应代码 / 职责边界                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ----------------- | --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Agent Host**    | 代理宿主        | 每个客户端窗口 1 个，由用户启动                 | VS Code、Claude Desktop 等宿主进程；负责对话与 LLM 工具调度，按配置拉起 `MCP Proxy`，并在面板内承载外层 iframe。（Web 宿主按规范内置的 Sandbox Proxy 属于 `Agent Host` 内部细节，不单列。）                                                                                                                                                                                                                  |
| 2   | **MCP Proxy**     | `ipab mcp` 代理 | 每个 `Agent Host` 连接 1 个，随宿主启停         | [mcp-bridge.ts](../../../../apps/cli/src/mcp-bridge.ts)。面向 `Agent Host` 的固定 stdio MCP 入口，`stdout` 仅输出 JSON-RPC 2.0、诊断走 `stderr`；负责按需拉起 `IPAB Daemon`、读取受保护的 `endpoint.json` 并转发 `/mcp` 流量。                                                                                                                                                                               |
| 3   | **IPAB Daemon**   | 常驻守护进程    | 每个 `state-dir` 本机单实例常驻                 | [daemon.ts](../../../../apps/cli/src/daemon.ts)、[daemon-mcp.ts](../../../../apps/cli/src/daemon-mcp.ts)、[daemon-session-registry.ts](../../../../apps/cli/src/daemon-session-registry.ts)。统一控制面：对外暴露固定 `session_*` 工具与 `Session Shell` 资源，对内拉起并托管 `App Process`，通过单一通用 Node IPC 通道注入 `globalThis.ipab` 并在开启 MCP 子通道后作为下游 MCP Client 按 `sessionId` 路由。 |
| 4   | **App Process**   | 应用后台进程    | 每个活跃会话 1 个，独立于 `Agent Host` 生命周期 | [child.ts](../../../../apps/cli/src/child.ts) + App Bundle。实际运行 App 业务代码的 Node 子进程；由 `IPAB Daemon` 通过通用 Node IPC 在入口前注入只读 `globalThis.ipab`。不监听任何 TCP 端口；若为 MCP App，则通过 `@ipab/mcp-apps-sdk` 在通用 IPC 之上挂载标准 `McpServer`。                                                                                                                                 |
| 5   | **Session Shell** | 通用会话外壳    | 按需 0..N 个，随聊天气泡/面板创建和销毁         | [daemon-mcp-shell.ts](../../../../apps/cli/src/daemon-mcp-shell.ts)。运行在 `Agent Host` 外层 iframe 中的通用空壳（`ui://ipab/session-host`），负责绑定单个 `sessionId`、拉取视图 HTML 并完成单会话 MCP 虚拟化转发。（刻意不称“Session Host”，避免与 `Agent Host` 混淆。）                                                                                                                                   |
| 6   | **App View**      | 应用前端视图    | 每个 `Session Shell` 实例内嵌 1 个              | 运行在 `Session Shell` 内层 `srcdoc` iframe 中的具体 App 前端 SPA，代码由对应 `App Process` 通过 `ui://` 资源提供；运行在浏览器沙箱中，不直接访问 `IPAB Daemon` 或 `App Process`。                                                                                                                                                                                                                           |

### 1.2 它们之间的通讯关系（5 条信道 A–E）

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│                                 1. Agent Host                                     │
│                                                                                   │
│   ┌──────────────────────┐  [A] postMessage (JSON-RPC)  ┌─────────────────────┐  │
│   │  Agent / MCP Client  │◄────────────────────────────►│  5. Session Shell   │  │
│   └──────────┬───────────┘                              │ ui://ipab/session-host│ │
│              │                                          └──────────┬──────────┘  │
│              │                                                     │ [B] postMessage
│              │                                                     │     (标准 MCP Apps)
│              │                                                     ▼             │
│              │                                          ┌─────────────────────┐  │
│              │                                          │    6. App View      │  │
│              │                                          │   (srcdoc iframe)   │  │
│              │                                          └─────────────────────┘  │
└──────────────┼────────────────────────────────────────────────────────────────────┘
               │ [C] stdio (MCP JSON-RPC 2.0)
               ▼
┌──────────────────────────────┐
│   2. MCP Proxy (ipab mcp)    │
└──────────────┬───────────────┘
               │ [D] 回环 HTTP POST /mcp (Bearer token + Host/Origin 校验)
               ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                                 3. IPAB Daemon                                    │
│     DaemonMcpServer (固定 session_* 工具) ◄─► SessionRegistry (按 sessionId 路由)  │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                                          │ [E] 专用 Node IPC (通用 App 信道，零 TCP 端口)
                                          │     ├─ 基础宿主能力 (globalThis.ipab)
                                          │     └─ 通用逻辑子通道 (按需承载标准 MCP Transport)
                                          ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                                4. App Process                                     │
│   @ipab/app-sdk (通用底座) ◄── @ipab/mcp-apps-sdk (MCP 层) ◄── 业务代码 / open-sdk │
└───────────────────────────────────────────────────────────────────────────────────┘
```

各条通讯链路的协议、方向与边界如下：

| 编号  | 通讯双方                       | 通道与协议                                                               | 方向与职责                                                                                                                                                                            |
| ----- | ------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A** | `Agent Host` ↔ `Session Shell` | `window.postMessage`（MCP Apps JSON-RPC 2.0）                            | 宿主与 `Session Shell` 做外层 `ui/initialize`、传递 `session_*` 工具结果与 `hostContext`；`Session Shell` 向外发起 `session_ui_fetch` / `session_ui_call` 等内部工具调用。            |
| **B** | `Session Shell` ↔ `App View`   | `window.postMessage`（**标准 MCP Apps JSON-RPC 2.0**）                   | **视图侧 ABI**。`App View` 只使用标准 `ui/initialize`、自己的原始工具名（`tools/call`）与资源 URI（`resources/read`）；`Session Shell` 负责绑定当前 `sessionId` 并转译到通道 A。      |
| **C** | `Agent Host` ↔ `MCP Proxy`     | 子进程 `stdin` / `stdout`（MCP JSON-RPC 2.0）                            | 宿主侧唯一需要配置的稳定 MCP 入口；用户无需为任何 `App Process` 修改 MCP 配置。                                                                                                       |
| **D** | `MCP Proxy` ↔ `IPAB Daemon`    | 回环 HTTP `127.0.0.1:<daemonPort>/mcp`（Streamable HTTP + Bearer token） | 将 `Agent Host` 的 MCP 流量透明转发给常驻 `IPAB Daemon`；`IPAB Daemon` 重启时由 `MCP Proxy` 自动刷新端点重连。                                                                        |
| **E** | `IPAB Daemon` ↔ `App Process`  | **专用 Node IPC**（与业务 `stdin`/`stdout` 隔离，**零监听端口**）        | **通用进程侧信道**。底层本身不感知 MCP：承载注入的 `globalThis.ipab` 基础能力（读写 Bundle、输出等）与中性的逻辑子通道原语；`@ipab/mcp-apps-sdk` 在其上按需封装标准 MCP `Transport`。 |

> **一句话总结通讯模型**：
>
> - `IPAB Daemon` 与 `App Process` 之间**只有一条通用 Node
>   IPC 信道（通道 E）**，不额外开回环 HTTP 端口，既消除本地端口暴露与发现竞态，又保持底层信道对 App 形态中立（非 MCP
>   App 照常运行）。
> - MCP 流量由 `@ipab/mcp-apps-sdk` 通过官方 MCP SDK 的 `Transport`
>   抽象复用通道 E；前端交互则走标准 MCP Apps `postMessage`（通道 B），中间由
>   `IPAB Daemon` + `Session Shell` 按 `sessionId` 路由与虚拟化隔离。

#### 核心架构定位：虚拟 OS 内核分层 + 零双轨 + 按 Session 虚拟化 MCP

如果把 `IPAB Daemon` 视作一个**虚拟操作系统内核**（IPFS / Bundle 读写是
**VFS 文件系统层**，`SessionRegistry` 是 **进程管理层**，通道 E 是
**用户态 ↔ 内核 syscall 通道**，`Session Shell` 则是面向 `Agent Host` 的
**显示合成器**），整个 App ABI 抽象层次就可以一步拉齐：

1. **三层解耦的用户态 App ABI / SDK 体系**：
   - **`@ipab/app-sdk`（Layer 0 / `libc`，Phase 1 已验收）**：定义
     `globalThis.ipab`
     的权威进程侧契约——6 项正交原语（`abiVersion`、`appCid`、`capabilities`、`get`、`put`、`openChannel`）及
     `IpabChannel` / `readBoundedStream` / `hasOpenExtension` /
     `hasRawBlockExtension`。**不感知 MCP，也不感知 Open**，服务所有 Node App
     Bundle。
   - **`@ipab/mcp-apps-sdk`（Layer 1
     / 用户态交互框架，零双轨，本阶段核心交付）**：构建在 `@ipab/app-sdk`
     之上，将通用 `openChannel("ipab.mcp")` 封装为标准 MCP
     `Transport`，提供服务端工具/视图/资源声明与纯浏览器 `/view`
     客户端；**不再支持 Web App**，也不含 `OpenSession`。
   - **`@ipab/open-sdk`（Layer 2 / 文档编辑领域框架，Phase 3 迁移）**：构建在
     `@ipab/app-sdk` 与 `@ipab/mcp-apps-sdk`
     之上，专注文档模型、事务、Checkpoint、Finish 与 Cancel（既有老应用的 Web
     UI 与 `OpenDescriptor` HTTP 兼容留在 Open
     SDK 与 Daemon 兼容路径中，不污染下层）。
2. **按 Session 虚拟化 MCP（与全局 IPAB
   MCP 及 Daemon 系统级 MCP 严格隔离）**：`IPAB Daemon` + `Session Shell` 充当
   **Virtual MCP
   Multiplexer（虚拟 MCP 多路复用器）**，向上与向下呈现两个完全隔离的 MCP 视图：

| MCP 视图                  | 面向谁              | 可访问的能力范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **全局 IPAB MCP**         | `Agent Host`（LLM） | 完整的 7 域系统能力（`swarm_*`、`fs_*`、`session_*`、`app_*`、`template_*`、`skill_*`、`profile_*`），可列举、切换和关闭任意 Session。                                                                                                                                                                                                                                                                                                                                             |
| **单 Session 虚拟化 MCP** | 单个 `App View`     | **仅限当前绑定的这一个 execution session**：由 **(1) 标准 MCP Apps `ui/*` 宿主 `postMessage` 协议** + **(2) 该 `App Process` 后端自身声明的 MCP 接口**（`visibility` 含 `"app"` 的工具与声明的资源）组成。**严禁**透传全局 IPAB MCP、直连 `IPAB Daemon` 系统级 MCP（包括不提供 View 侧委托直连）或跨 Session 访问。若 App 需要系统级能力，一律由 `App Process` 通过 Layer 0（`capabilities` / `get`/`put` / `openChannel("ipab.sys.*")`）向内核申请后封装为自身业务 MCP 工具暴露。 |

#### 视图形态：按会话隔离的独立自包含 SPA（非全局大 SPA，非 MPA）

- **不是“整个 IPAB
  MCP 暴露一个全局大 SPA”**：虽然 Daemon 对外只声明了一个静态壳 URI
  `ui://ipab/session-host`，但它只是轻量的**外壳模板**。Agent Host 每次渲染
  `session_open` / `session_exec` / `session_view`
  的结果时，都会实例化一个独立的外壳 iframe；外壳把 `sessionId` 与 `viewUri`
  保存在各自的**内存闭包**里（绝不使用 `localStorage` / `sessionStorage` /
  `BroadcastChannel`），因此多个会话的视图可同时并存、互不干扰。
- **路由到每个 `(sessionId, viewUri)` 后是一个独立的自包含 SPA**：外壳通过
  `session_ui_fetch` 拉取该会话对应的 `ui://` 资源 HTML，并加载到内层 `srcdoc`
  iframe。受 MCP
  Apps 沙箱模型限制（`opaque origin`、无静态文件服务器、禁止外网请求），内层视图不能做传统 MPA 的 URL 跳转或相对路径加载，必须将 JS/CSS 内联为单文件 HTML，在内部以 SPA 方式完成状态切换。
- **多视图与同视图复用**：一个 App 可声明多个 `ui://`
  资源（每个资源各自是一个独立单页 SPA）。当再次收到同一 `(sessionId, viewUri)`
  的工具结果时，外壳**不重建 `srcdoc`**，只转发
  `ui/notifications/tool-result`，保留 SPA 当前状态与输入焦点；仅当切换到不同
  `sessionId` 或不同 `viewUri` 时才重新加载内层 `srcdoc`。

### 1.3 现状的三处耦合与本设计的核心结论

看清上面的拓扑后，就能直接定位今天“MCP Apps 耦合在 `@ipab/open-sdk`
里”实际卡在三个环节：

1. **缺少通用 App
   SDK 底座，导致上层强耦合 Open**（[apps/cli/src/context.ts](../../../../apps/cli/src/context.ts)、[packages/open-sdk/src/mcp-apps/index.ts](../../../../packages/open-sdk/src/mcp-apps/index.ts)、[run.ts](../../../../packages/open-sdk/src/run.ts)）：
   当前没有独立的 `@ipab/app-sdk`，通用 `AppContext`
   散落在 CLI 内部，各场景 SDK 各自手写对齐类型；`defineMcpApp` /
   `createMcpAppServer` 直接绑定 `OpenSession`，`runMcpApp` 走
   `runOpenApp`，普通工具型 App 无法直接使用。
2. **进程侧发现仍依赖 `stdout`
   与回环 HTTP 端口**（[packages/bundle/src/open.ts](../../../../packages/bundle/src/open.ts)、[apps/cli/src/daemon-session-registry.ts](../../../../apps/cli/src/daemon-session-registry.ts)）：
   `IPAB Daemon` 目前靠解析 `App Process` `stdout` 上的单行 `OpenDescriptor`
   JSON 来发现回环 HTTP `/mcp` URL——既强制要求 `bundleCid`、污染业务
   `stdout`，又在已有 Node IPC 之外多开了一条冗余的回环 TCP 信道。
3. **统一 Shell 与会话管理层的协议缺口**（[apps/cli/src/daemon-mcp-shell.ts](../../../../apps/cli/src/daemon-mcp-shell.ts)、[apps/cli/src/daemon-mcp.ts](../../../../apps/cli/src/daemon-mcp.ts)）：
   通道 A/B/E 之间面向 Open
   Note 最小闭环演进，存在 6 处通用化必须补齐的协议差异（能力声明字段位置、Shell 内层握手返回空
   `hostCapabilities`、首次输入/结果重放、`resources/read` 转发、`_meta`
   保真以及 `exec` 默认只读与退出误判，详见第四节）。

由此得出本设计的五条核心结论：

1. **三层 App ABI 一步拉齐**：新建极薄的通用底座
   `@ipab/app-sdk`，在其上建零双轨的 `@ipab/mcp-apps-sdk`，`@ipab/open-sdk`
   作为上层领域适配。
2. **单一通用 IPC 信道（零 TCP 端口）**：`IPAB Daemon` 与 `App Process`
   之间只保留通道 E（Node
   IPC）。底层信道对 App 形态中立，仅提供通用宿主能力与中性逻辑子通道；`@ipab/mcp-apps-sdk`
   在其上封装标准 MCP `Transport`，彻底取消新 App 的回环 HTTP 端口。
3. **按 Session 虚拟化 MCP 与严格隔离**：每个 `App View`
   只看到当前绑定的单 Session 虚拟化 MCP（标准视图 ABI + 该 `App Process`
   后端 MCP），与全局 IPAB MCP 严格隔离。
4. **视图侧坚持标准 MCP Apps 协议**：通道 B 遵循官方 `postMessage` JSON-RPC
   2.0，不向 iframe 注入私有全局对象；`App View` 直接使用原始工具名与 `ui://`
   URI，由 `Session Shell` 透明绑定并转发。
5. **不是单纯搬包**：需要同步补齐通用 IPC 子通道、Shell 协议保真与普通执行的退出归因。

---

## 二、问题 1：App 进程侧与视图侧双端 ABI 设计

### 2.1 两端 ABI 与独立版本体系

整个链路围绕两端稳定的 ABI 展开，各自使用独立演进的版本体系：

| ABI 边界                                    | 通信双方                      | 传输方式                                  | 版本体系                                              | 传递内容                                                           |
| ------------------------------------------- | ----------------------------- | ----------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------ |
| **进程侧通用 ABI**（`@ipab/app-sdk`）       | `App Process` ↔ `IPAB Daemon` | 通道 E：专用 Node IPC                     | **独立整数版本**（`abiVersion: 1`）                   | 仅可序列化数据：基础宿主 RPC（Bundle 读写/输出）与中性逻辑子通道帧 |
| **进程侧 MCP 承载**（`@ipab/mcp-apps-sdk`） | `App Process` ↔ `IPAB Daemon` | 复用通道 E 上的 `ipab.mcp` 逻辑子通道     | 标准 MCP 协议版本 + `io.modelcontextprotocol/ui` 扩展 | 官方 MCP SDK 标准 `JSONRPCMessage`（工具/资源发现、调用与取消）    |
| **视图侧 ABI**（`@ipab/mcp-apps-sdk/view`） | `App View` ↔ `Session Shell`  | 通道 B：`window.postMessage` JSON-RPC 2.0 | **MCP Apps 日期版本**（`2026-01-26`）                 | UI 握手、宿主上下文、工具输入/结果、UI 发起的工具/资源调用与卸载   |

> **关键原则**：
>
> - `abiVersion` 独立于 SDK npm 版本、旧 Open Descriptor `version` 和 MCP
>   Apps 日期版本。
> - 进程 IPC 只传可序列化数据：JS handler、业务模型与 `McpServer` 实例留在
>   `App Process` 内；宿主 `AppContext` 绝不注入到 `App View`。
> - `App Process` 的 MCP `initialize` 与 `App View` 的 `ui/initialize`
>   是两次独立协商；`Session Shell` 不能因为自己实现了某方法就假定 `Agent Host`
>   也支持。

---

### 2.2 进程侧注入 ABI（Phase 1 已落地契约对齐）

Phase 1（`af4d426` / `09d76ed`）已落地
`@ipab/app-sdk`（[packages/app-sdk/src/types.ts](../../../../packages/app-sdk/src/types.ts)、[index.ts](../../../../packages/app-sdk/src/index.ts)、[protocol.ts](../../../../packages/app-sdk/src/protocol.ts)）与内核侧
[ContextServer](../../../../apps/cli/src/ipc.ts)，权威契约如下：

- **6 项正交原语（`IpabAppContext`）**：`abiVersion`（当前为
  `1`）、`appCid`、`capabilities`（`ReadonlySet<string>`）、`get(target, path?, options?)`、`put(path, content, options?)`、`openChannel(name, options?)`。
- **通用子通道接口（`IpabChannel`）**：
  - `readonly channelId: string`、`readonly name: string`、`readonly closed: boolean`
  - `send(message: JsonRpcMessage): Promise<void>`、`onMessage(listener: (message: JsonRpcMessage) => void): () => void`、`onClose(listener: (reason?: string) => void): () => void`、`close(reason?: string): Promise<void>`
  - 天然承载 JSON-RPC 2.0 plain object，由 `validateChannelPayload`
    校验（默认单帧上限 `IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES = 1 MiB`、在途上限
    `IPAB_CHANNEL_MAX_IN_FLIGHT = 64`、监听前缓冲
    `IPAB_CHANNEL_PRE_LISTENER_BUFFER = 64`）。
- **资产读取与扩展能力**：
  - App 内部资产读取统一走 `context.get(context.appCid, path)`（返回
    `VfsNode`）+ `readBoundedStream(node.content, maxBytes)`；
  - Open 扩展通过 `hasOpenExtension(context)` / `requireOpenExtension(context)`
    访问；原始块扩展通过 `hasRawBlockExtension(context)` /
    `requireRawBlockExtension(context)` 访问。
- **唯一 `ipab.*` 顶层通道命名空间**：MCP Apps 内置通道定名为
  **`"ipab.mcp"`**（由 `isReservedIpabChannel` 归属 `ipab.*` 内核命名空间）。
- **`IPAB Daemon` 托管接入点**：`cli-daemon.ts` 与 `daemon-api.ts` 代理路径强制
  `enableChannels: false`（调用 `openChannel` 返回
  `CHANNEL_UNSUPPORTED`）。因此 Phase 2 中由 `IPAB Daemon` 直接托管的
  `SessionRegistry` 子进程必须通过 `ContextServer`（`enableChannels: true` +
  `channels: new Map([["ipab.mcp", mcpChannelHandler]])`）建立直接 Node
  IPC 通道，从而在 `IPAB Daemon` 进程内直接收发 `"ipab.mcp"` 帧并对接下游 MCP
  `Client`。

#### `@ipab/mcp-apps-sdk` 如何基于 `IpabChannel` 封装 MCP Transport

`@ipab/mcp-apps-sdk` 在 `App Process` 内完全不需要启动 HTTP 服务器，只需两步：

1. 检查 `context.abiVersion >= 1` 与
   `context.capabilities.has("channels")`，调用
   `context.openChannel("ipab.mcp", { metadata, signal })`
   开启逻辑子通道（若旧运行时缺失支持或通道不可用，直接透出
   `IpabAbiError`，绝不伪造 `OpenDescriptor` 写 `stdout`）；
2. 用独立模块把 `IpabChannel` 包装成 `@modelcontextprotocol/sdk` 的标准
   `Transport`（实现 `start` / `send` / `close` / `onmessage` / `onerror` /
   `onclose`），直接交给 `mcpServer.connect(transport)`。

`IPAB Daemon` 在 `ContextServer` 上注册的 `"ipab.mcp"` `KernelChannelHandler`
收到 `onOpen(endpoint, ctx)` 后，在同一条 Node IPC 的对端把
`KernelChannelEndpoint` 包装成标准 `Transport`，连上标准 MCP `Client` 并完成
`initialize` 与 `tools/list` / `resources/list` 发现后，确认通道就绪并登记到
`SessionRegistry`：

```text
App Process (@ipab/app-sdk + @ipab/mcp-apps-sdk)            IPAB Daemon (ContextServer + SessionRegistry)
    │                                                                     │
    ├─ 1. getAppContext({ minAbiVersion: 1 }) + 检查 capabilities.channels│
    ├─ 2. context.openChannel("ipab.mcp", { metadata? }) ────────────────►│
    │                                                                     ├─ 3. ContextServer 绑定权威 runId / appCid / pid
    │                                                                     │     (若声明 open-v1 则校验 beginOpenSession)
    │◄──────────────────── 4. 确认开启，返回 channelId ◄──────────────────┤
    ├─ 5. 将 IpabChannel 包装为 MCP Transport 并 connect(McpServer)       ├─ 5'. 将 KernelChannelEndpoint 包装为 Transport 并 connect(Client)
    │◄══════════════ 6. 标准 MCP initialize + tools/resources 发现 ══════►│
    │                                                                     ├─ 7. 登记 SessionRegistry -> 会话可调用
```

#### 关键契约约束

1. **宿主掌握权威身份**：`openChannel("ipab.mcp")` 不接受应用自报
   `sessionId`、`runId`、`appCid` 或虚构的 `bundleCid`；`IPAB Daemon` 直接从当前
   `ContextServer` 对应的 execution 绑定真实身份。
2. **底层信道协议中立**：非 MCP App（如纯命令行批处理 App）不调用
   `openChannel("ipab.mcp")`，`IPAB Daemon` 不会为其创建任何 MCP
   Client 或 Session，既有 `argv`/`stdin`/`stdout`
   与输出空间行为 100% 保持不变。
3. **单执行单 `ipab.mcp` 通道与帧界限**：Phase 1 `ContextServer`
   已强制同一通道名同时仅允许一条活跃通道，重复开启 `"ipab.mcp"` 明确以
   `CHANNEL_ALREADY_OPEN`
   拒绝；单帧上限、在途背压（64）与监听前缓冲（64）均直接复用 Phase
   1 协议层校验。
4. **零监听端口与天然进程隔离**：`App Process` 不再监听任何 `127.0.0.1`
   TCP 端口，不存在本机其他进程直连、DNS rebinding 或端口泄漏风险；`App Process`
   退出时 OS 管道原子关闭，彻底消除僵尸 socket。
5. **关闭与故障边界**：
   - `channel.close()` 仅关闭 `"ipab.mcp"`
     逻辑子通道并撤销 MCP 接口暴露，不等于执行完成、取消或保存；进程退出时由
     `IPAB Daemon` 兜底回收。
   - 若开启或 MCP `initialize` 失败、或被 `AbortSignal`
     取消，SDK 自动关闭子通道并清理
     `McpServer`，错误保留阶段、错误码与诊断信息。
   - 区分 **Node IPC 断开**（进程与 Daemon 失联，接口不可用）与 **`Agent Host`
     断连**（仅视口脱管，`App Process` 与通道 E 保持存活）。
   - `metadata.lifecycle = { kind: "open-v1" }` 仅在 `IPAB Daemon` 已验证
     `beginOpenSession` 的 execution 上允许声明，不能绕过 Open 结果协议。

#### 方案对比：为什么选择“通用 IPC 子通道 + 标准 MCP Transport”

| 候选路线           | 做法                                                                                                                       | 结论与理由                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **方案 A（推荐）** | 复用既有 Node IPC（通道 E），通过 `@ipab/app-sdk` 提供中性 `openChannel`，由 `@ipab/mcp-apps-sdk` 封装标准 MCP `Transport` | **采纳**。零 TCP 端口、零发现竞态、零业务 `stdout` 污染；JSON-RPC 关联、并发与取消全部复用官方 MCP SDK；底层信道不绑死 MCP。                                               |
| 方案 B             | Node IPC 注册 URL + App 自启回环 Streamable HTTP `/mcp`                                                                    | **不选**。在统一 `IPAB Daemon` 架构下多出一条冗余 TCP 信道，每个 App 都要自带 HTTP Server 与安全防护。（仅保留 Daemon 侧 HTTP 下游客户端兼容旧 `OpenDescriptor` 老应用。） |
| 方案 C             | 放宽 `OpenDescriptor.bundleCid` 为可选，继续靠 `stdout` 发现                                                               | **不选**。污染普通 App 的业务 `stdout`，且将通用执行协议与 Open 领域结构混为一谈。                                                                                         |

---

### 2.3 视图侧 ABI（`Session Shell` ↔ `App View`）

#### 核心原则：标准协议，不设私有全局注入

官方 MCP
Apps 规范（`2026-01-26`）在设计决策中明确否决了“宿主向 iframe 注入全局 JS 对象”的方案，统一采用
**`window.postMessage` 上的 JSON-RPC 2.0**。因此：

- IPAB **不要求**也不承诺向 `App View` 注入 `window.ipab`、`window.mcp`
  或任何宿主 token。
- 延续 `202612061518b5b5` 已确认的依赖决策（仓库当前使用
  `@modelcontextprotocol/sdk@1.32.2` 且开启 `strictPeerDependencies`，与
  `@modelcontextprotocol/ext-apps@2.x` 的 `@modelcontextprotocol/core ^2.0.0`
  peer 不兼容），独立 SDK 的浏览器入口 `@ipab/mcp-apps-sdk/view`
  继续提供**零额外运行时依赖的规范兼容客户端**。
- 同时，正因为底层完全遵循标准 MCP Apps `postMessage` 协议，开发者既可以使用
  `@ipab/mcp-apps-sdk/view`，也可以在 `App View` 中直接使用官方
  `@modelcontextprotocol/ext-apps` 客户端——两者对 `Session Shell` 完全透明。

#### 视图挂载与交互时序

```text
Agent Host               Session Shell (外层)                 App View (内层 iframe)       IPAB Daemon -> App Process
    │                              │                                    │                         │
    ├─ 1. 挂载 ui://ipab/session-host                                   │                         │
    │◄─ ui/initialize ─────────────┤                                    │                         │
    ├─ hostContext/capabilities ──►│                                    │                         │
    │◄─ ui/notifications/initialized                                    │                         │
    │                              │                                    │                         │
    ├─ 2. tool-input / tool-result (含 sessionId, viewUri, 绑定元数据) ─►│                         │
    │                              ├─ 缓存输入与结果                     │                         │
    │                              ├─ 3. session_ui_fetch ───────────────────────────────────────►│
    │                              │◄── 返回 HTML + _meta.ui ─────────────────────────────────────┤
    │                              ├─ 4. 加载内层 srcdoc ──────────────►│                         │
    │                              │◄── 5. ui/initialize ───────────────┤                         │
    │                              ├─ 6. 校验版本，返回交集后的          │                         │
    │                              │     hostCapabilities & hostContext►│                         │
    │                              │◄── 7. ui/notifications/initialized ┤                         │
    │                              ├─ 8. 按序重放解包后的 tool-input     │                         │
    │                              │     与 tool-result ───────────────►│                         │
    │                              │                                    │                         │
    │                              │◄── 9. tools/call("my_tool", args) ─┤ (App 原始工具名)         │
    │◄─ session_ui_call(绑定, my_tool, args) ───────────────────────────┤                         │
    │                              │ ──────────────────────────────────►│ (经 Daemon 路由到绑定会话)│
    │                              │◄── 返回原始 CallToolResult ─────────┼─────────────────────────┤
    │                              ├─ 10. 原样返回给 App View ─────────►│                         │
    │                              │                                    │                         │
    ├─ 11. ui/resource-teardown ──►├─ 转发 teardown，有界等待确认 ──────►│ (仅清理定时器/监听)     │
    │◄─── 确认 teardown ───────────┤◄── 确认 ───────────────────────────┤ (绝不触发 finish/cancel) │
```

#### 视图侧标准消息与适配要求

| 交互环节             | `App View` 侧标准契约                                                                                                          | `Session Shell` 的适配职责                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **初始化握手**       | View 发送 `ui/initialize`（含 `protocolVersion`、`appInfo`、`appCapabilities`），收到响应后发送 `ui/notifications/initialized` | 校验协议版本；返回真实 `hostInfo`、`hostContext` 以及**准确交集后的 `hostCapabilities`**（不能再返回空对象 `{}`）                       |
| **输入与结果投递**   | 握手完成后接收 `ui/notifications/tool-input`、随后接收 `ui/notifications/tool-result` 或 `tool-cancelled`                      | 在内层未 `initialized` 前有界缓存当前调用的输入与结果，就绪后按序重放；投递给 View 时解包出下游真实业务结果，不暴露 IPAB 路由包装       |
| **工具调用**         | View 调用 `tools/call`，参数为 App 自己的原始工具名                                                                            | Shell 外侧转为 `session_ui_call` 并附带会话绑定；返回完整下游 `CallToolResult`（含 `content`、`structuredContent`、`isError`、`_meta`） |
| **资源读取**         | View 调用 `resources/read`，参数为 App 自己的资源 URI                                                                          | Shell 转发至绑定会话的资源读取（新增内部受限转发入口），严格限定只能读绑定会话已声明的资源，不代理其他会话、宿主文件或外部 URL          |
| **宿主交互与上下文** | `ui/message`、`ui/update-model-context`、`ui/notifications/size-changed`、`ui/notifications/host-context-changed` 等           | 按能力协商结果转发；不支持的方法明确返回 JSON-RPC 方法不支持/能力不可用错误，绝不静默吞掉或假装成功                                     |
| **视图卸载**         | 接收 `ui/resource-teardown` 请求并返回确认                                                                                     | 有界等待内层确认后释放监听、计时器与在途 RPC；**绝不**将视图销毁转为 `finish`、`cancel` 或进程终止                                      |

#### 能力交集与严格单 Session 虚拟化边界

- **严格单 Session 虚拟化隔离**：内层 `App View`
  只能看到当前绑定的这一个 execution session 的封闭 MCP 视图——由标准 MCP Apps
  `ui/*` 宿主 `postMessage` 协议 + 该 `App Process` 后端声明且 `visibility` 含
  `"app"` 的工具与声明的资源组成。全局 `fs_*`、`swarm_*`、`session_*` 等 IPAB
  Daemon 系统级 MCP 接口**绝不**暴露给内层 View（也不提供经后端申请后让 View 委托直连 Daemon 系统 MCP 的旁路）；若 App 需要系统级能力，一律由
  `App Process` 通过 Layer 0（`capabilities` / `get`/`put` /
  `openChannel("ipab.sys.*")`）向内核申请并自行封装为业务 MCP 工具暴露。View 侧不引入
  `ipab/*` 保留命名空间，保持 100% 纯粹的标准 MCP Apps 协议。
- **能力交集原则**：Shell 返回给内层的 `hostCapabilities`
  中，由外层宿主承担的能力（如
  `openLinks`、对话消息/上下文更新）必须取“外层实际支持 ∩
  Shell 已实现转发 ∩ 当前视图策略允许”的交集；由 IPAB 虚拟化层直接承担的能力（`serverTools`、`serverResources`）单独如实声明。
- **消息隔离与防串帧**：接收端同时校验 JSON-RPC 结构、方法白名单和
  `event.source`（已知 origin 时同时校验精确 origin；opaque-origin
  iframe 发送端可能需要 `"*"`，但接收端不得免除 `source`
  绑定）。每次挂载维护独立的 `mountGeneration` 与 request
  ID 映射，旧视图的晚到响应自动丢弃，不会污染新视图。

---

## 三、问题 2：执行会话发现、接入与准确路由

### 3.1 端到端接入流程

1. **创建 execution**：`Agent Host` 调用 `session_exec` / `session_open`，经
   `MCP Proxy` 转发至 `IPAB Daemon`；由 `IPAB Daemon` 拉起 `App Process`
   并分配权威 `runId`。
2. **按需开启 `ipab.mcp` 子通道**：未接入 MCP
   Apps 的普通 App 照常运行，`argv`、`stdin`、`stdout`
   与普通输出空间完全不变。接入 `@ipab/mcp-apps-sdk` 的 `App Process` 通过
   `context.openChannel("ipab.mcp")` 在既有 Node IPC（通道 E，`ContextServer`
   路径）上挂载标准 `McpServer`；非 Open App 不会额外解析内容 CID 或
   `--no-open`，也不会监听任何 TCP 端口。
3. **完成发现后就绪**：`IPAB Daemon` 在对端 `KernelChannelEndpoint` 接上标准 MCP
   `Client`，完成 `initialize` 与工具/资源拉取后，在 `SessionRegistry`
   中将会话标记为可调用。若 `session_exec` 明确要求交互会话，但 `App Process`
   在启动超时内既未开启 `"ipab.mcp"` 子通道也未输出兼容
   `OpenDescriptor`，则明确报启动超时，不把任意 `stdout` 当作 Descriptor。
4. **静态统一入口**：Agent 仍只看到固定的 `session_list` / `session_inspect` /
   `session_call` / `session_view` / `session_close`
   等静态工具；单个 App 的业务工具不注入顶级 `tools/list`，避免多会话污染。
5. **视图绑定与失效**：`Session Shell` 绑定到准确的 execution session；一旦
   `"ipab.mcp"` 子通道关闭或进程退出，绑定立即失效，后续调用明确报错。

### 3.2 并行会话隔离、多视图发现与挂载绑定

- **隔离路由键**：下游工具与资源的内部路由键分别为 `(sessionId, toolName)` 与
  `(sessionId, resourceUri)`。同一 App 的两个并行 execution 可以使用完全相同的工具名（如
  `get_status`）和视图 URI（如 `ui://my-app/main`），互不串用。
- **完整视图发现**：MCP Apps 规范允许服务端不在 `resources/list`
  中列出 UI-only 资源，仅通过工具 `_meta.ui.resourceUri` 引用。因此
  `IPAB Daemon` 发现视图时必须**合并 `resources/list` 与 `tools/list` 中的
  `_meta.ui.resourceUri`**，并对后者按准确 URI 做读取校验，不能只取
  `resources/list` 的第一项。多视图场景由调用方指定
  `viewUri`，缺省使用应用明确的默认视图，拒绝将未声明的任意字符串直接透传给
  `readResource`。
- **单次通道生命周期内能力稳定**：v1 每次有效开启 `"ipab.mcp"`
  子通道后保持工具与视图集合稳定，不声明未实现的 `listChanged` 或
  `subscriptions`。如需重建服务，先显式关闭旧子通道再重新开启，旧通道的视图与请求不能命中新实例。
- **防越权挂载绑定**：`Session Shell` 的会话绑定必须来自可信的 `session_*`
  工具响应，`App View` 不可自行篡改 `sessionId`。建议在返回给 `Session Shell`
  的 View 专用 `_meta`
  中下发**不透明挂载绑定令牌**，将其与外层 MCP 视口连接、`sessionId`、`channelId`
  及 `viewGeneration` 关联；`IPAB Daemon` 处理内部 `session_ui_fetch` /
  `session_ui_call` / 视图资源读取时同时校验该绑定，避免仅凭可猜测的 `sessionId`
  字符串访问其他视图的能力（该绑定仅用于本地视口路由防串用，不构成远程身份系统或执行沙箱）。

---

## 四、问题 3：标准协议与 IPAB 适配边界

### 4.1 职责划分

| 维度       | 标准 MCP / MCP Apps（直接遵循）                                                              | IPAB 适配层（内核与虚拟化契约）                                                                   |
| ---------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 进程与发现 | 标准 MCP `Transport`、`initialize`、`tools/list`、`resources/list`                           | `@ipab/app-sdk` 通用 `globalThis.ipab` 注入、中性 `openChannel`、内核 `runId` 与 `sessionId` 关联 |
| 宿主暴露   | `ui://` 资源、`text/html;profile=mcp-app`、`_meta.ui` 与 `visibility`                        | 固定 `session_*` 元工具与统一 `Session Shell`（`ui://ipab/session-host`）                         |
| 视图通信   | `ui/initialize`、标准 `tools/call` / `resources/read`、`hostContext`、`ui/resource-teardown` | `Session Shell` 捕获原始工具名/URI，经绑定令牌路由到对应 execution session                        |
| 安全策略   | 资源 `_meta.ui.csp`、`permissions`、`domain`、`prefersBorder`                                | 校验并执行可承载的资源策略；超出当前 `Session Shell` 能力边界时显式报错或降级                     |

### 4.2 返回值保真与可见性控制

- **View 路径保真**：经 `session_ui_call` 返回给内层视图的结果必须完整保留下游
  `CallToolResult` 的所有 `content`
  块（文本、图片、嵌入式资源等）、`structuredContent`、`isError` 与
  `_meta`，不得扁平化为纯文本，也不得把 `_meta` 拼入面向模型的可见 `content`。
- **Model 路径与解包**：模型经 `session_call`
  调用时保持现有公开响应结构兼容；当该次调用结果通过
  `ui/notifications/tool-result` 投递给 `App View` 时，`Session Shell`
  必须解包出下游真实结果，而不是把 IPAB 的 `{ sessionId, tool, result }`
  路由包装直接喂给 `App View`。
- **错误与取消语义**：业务失败走 `isError: true`，协议/参数/权限错误走 JSON-RPC
  error；超时与取消明确区分。单次请求取消沿链路透传到对应下游请求，不关闭整个 execution，不承诺回滚外部副作用，也不自动重试可能有写入副作用的工具。
- **双向可见性执行**：`visibility` 缺省遵循规范 `["model", "app"]`。不仅在
  `tools/list` 过滤，更在 `session_call`（要求含 `"model"`）与
  `session_ui_call`（要求含 `"app"`）两条转发路径分别强制校验。

### 4.3 现有实现必须配套补齐的 6 项协议差异

| #   | 现状问题（基于当前代码）                                                                                                                                  | 配套修正目标                                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `daemon-session-registry.ts` 将下游扩展能力放在 `capabilities.experimental`，而 `open-sdk` 的 `hasMcpAppsUiCapability` 检查的是 `capabilities.extensions` | 按规范统一使用 `capabilities.extensions["io.modelcontextprotocol/ui"]`，并验证当前 `@modelcontextprotocol/sdk@1.32.2` 的实际序列化与校验行为 |
| 2   | `daemon-mcp-shell.ts` 回复内层 `ui/initialize` 时返回 `hostCapabilities: {}`，且未校验内层 `protocolVersion`                                              | 实现版本校验与真实能力交集协商（至少如实声明 `serverTools`、`serverResources` 及外层支持的宿主能力）                                         |
| 3   | 内层 iframe 尚未 `initialized` 时到达的 `tool-input` / `tool-result` 缺少有界缓存与有序重放                                                               | 在 Shell 中缓存首次挂载期间的完整输入与结果，待内层就绪后按 `tool-input` → `tool-result` 顺序投递                                            |
| 4   | `fetchViewHtml` 仅提取 HTML 文本，丢失资源 `_meta.ui`；`session_ui_call` 返回路径未透传下游 `_meta`                                                       | 全链路保真传递资源 `_meta.ui` 与工具结果 `_meta`                                                                                             |
| 5   | Shell 内层暂不支持 `resources/read` 与 `ui/notifications/size-changed` 等标准交互                                                                         | 补齐绑定会话内的 `resources/read` 转发；对尺寸与宿主动作按协商能力处理，不支持则明确报错                                                     |
| 6   | `exec` 会话在 `SessionRegistry` 中默认初始化为 `readOnly: true`，且正常退出在部分路径会被标为 `crashed`                                                   | 将“普通执行的业务可写性”、“是否具备 Open 保存能力”与“进程退出归因”拆分为独立状态，不再从 `mode` 或是否含 `finish` 工具猜测                   |

### 4.4 统一 Shell 的 CSP 与嵌套承载边界

官方规范要求宿主严格按 `resources/read` 返回的 `_meta.ui.csp`
执行策略，且未声明域名一律禁止。由于 IPAB 当前采用固定单一 Shell（`ui://ipab/session-host`，默认声明空域）并在内部以
`srcdoc` 嵌套 App View，内层无法突破父级 Shell 的 CSP 限制。

因此本期的明确策略为：

- **默认支持范围**：自包含、无外部网络请求、无额外浏览器 `permissions`、无专属
  `domain` 要求的离线视图（保留规范要求的资源元数据与应用严格默认 CSP）。
- **真实验证要求**：固定 Shell 内部嵌套 `srcdoc` iframe 是否被目标真实 MCP
  Apps 宿主（如 VS
  Code）的 CSP 允许，必须在真实宿主中实测验证，不能仅凭单元测试或空域声明推断可用。
- **超范围与不可承载时的行为**：若某个 App 视图声明了外部域、`permissions` 或
  `domain`，**不得**静默剥离后宣称支持，也**不得**通过放开固定 Shell 的全局 CSP 来兼容——应明确报告不支持原因，并按 MCP
  Apps 渐进增强规范回退为纯文本工具交互（`session_call`），execution
  session 继续保持存活。若后续业务需要支持外网/权限视图，需另行立项采用可被宿主逐一审查的独立视图策略。

---

## 五、问题 4：生命周期与故障语义

通用化之后，必须严格区分三个彼此独立的生命周期：

1. **`App Process`（进程生命周期）**：由 `IPAB Daemon`
   启动与回收，负责业务状态与普通执行输出。
2. **下游 MCP 连接（通信生命周期）**：由 `IPAB Daemon`
   按需建立与维护，依附于有效 `"ipab.mcp"` 子通道（`channelId`）。
3. **`Session Shell` / `App View`（展示生命周期）**：由 `Agent Host`
   创建与销毁，只是通往活跃会话的临时窗口。

### 5.1 通用 App 与 Open App 的事件行为对照

| 场景 / 事件                             | 通用 App Execution 行为                                                                                            | Open App 专属行为（在通用之上叠加）                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| **Agent Host 断连**                     | 取消该连接的在途请求；execution 保持运行并进入 `detached` 状态，可被后续宿主重新接管                               | 不自动触发 `checkpoint`、`finish` 或 `cancel`                                                                            |
| **UI 视图销毁或加载失败**               | 仅清理当前视口挂载资源；execution 与下游 MCP 保持存活，可重新 `session_view` 或改用纯文本 `session_call`           | 不提交最终 Bundle                                                                                                        |
| **下游 MCP 连接异常**                   | 当前工具/资源调用明确报错（不能因进程存活就假装可用）；重连时重新核验注册身份                                      | 不把连接失败视为完成                                                                                                     |
| **进程自然退出**                        | 根据真实退出码、信号、取消记录与执行输出归因：**退出码 0 且未取消为正常完成，不再误标 `crashed`**                  | 仍按 `beginOpenSession` 与 `submitBundleResult` 规则判定是否成功提交最终 Bundle                                          |
| **显式关闭普通会话**                    | 停止接收新调用，排空/取消在途请求，有界停止进程；强制终止或取消不得标记保存成功                                    | 不适用原格式保存                                                                                                         |
| **显式关闭 Open 会话（`save: true`）**  | 通用 SDK 不生成保存能力，也不猜测名为 `finish` 的业务工具                                                          | 通过已声明的 `open-v1` 适配完成 `finish`、等待结果提交与进程正常退出；保存失败保持可重试，绝不在强杀后返回 `saved: true` |
| **显式关闭 Open 会话（`save: false`）** | 若无 `open-v1` 适配，按普通会话显式关闭，不误调同名业务工具                                                        | 执行 `cancel`，不提交最终结果                                                                                            |
| **Daemon 重启**                         | 重新核对持久化记录与存活进程：可重连者恢复为 `detached`，已退出/失联者明确标为不可接管或 `crashed`，不复用过期端口 | 不承诺恢复未保存的内存模型                                                                                               |

### 5.2 `session_close` 与保存语义边界

- 保持现有 `session_close`
  公开参数兼容，但不把 Open 语义泛化给普通 App：对未声明 `open-v1`
  能力的普通会话传入 `save: true` 或 `publishTarget`
  时，必须明确返回参数/能力错误。
- `saved: true` 与 `outputCid`
  必须来自宿主已验证的真实结果协议与正常进程退出，而不能仅凭调用入参的布尔值或下游工具返回的任意字符串判定。
- `@ipab/mcp-apps-sdk` 暴露的 `close()` / `stop()` 仅关闭 `McpServer` 与
  `"ipab.mcp"`
  逻辑子通道，普通 App 自行决定何时自然退出以及是否写入普通输出空间。

---

## 六、包边界、开发者体验与 Phase 2 落地路径

### 6.1 目标分层与依赖方向

Phase 1 已落地 `@ipab/app-sdk`（Layer 0）；本阶段（Phase 2）新增独立包
**`@ipab/mcp-apps-sdk`**（Layer 1），依赖方向严格单向，禁止任何反向耦合：

```text
@ipab/app-sdk (Layer 0 / Phase 1 已验收：IpabAppContext 6 原语 + IpabChannel)
       ▲
       ├─────────────────────────────────┐
       │                                 │
@ipab/mcp-apps-sdk                  apps/cli (IPAB Daemon ContextServer / SessionRegistry / Session Shell)
 (Layer 1 / Phase 2：ipab.mcp Transport + 纯浏览器 /view)
       ▲
       │ (Phase 3 迁移，本阶段不改动 @ipab/open-sdk)
@ipab/open-sdk (Layer 2 / 文档编辑领域框架)
```

| 层级                                              | 类比 OS 分层              | 核心职责                                                                                                                                                               | 严禁出现的耦合                                                     |
| ------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **`@ipab/app-sdk`**（Phase 1 已验收）             | `libc` / 内核 ABI         | 权威定义 `globalThis.ipab`（6 项正交原语：`abiVersion`、`appCid`、`capabilities`、`get`、`put`、`openChannel`）、`IpabChannel`、`readBoundedStream` 及扩展守卫         | 不依赖 MCP SDK、Open 或 Web 桥接；普通 Node App 可单独依赖         |
| **`@ipab/mcp-apps-sdk`**（服务端入口）            | 用户态交互框架            | 将 `@ipab/app-sdk` 的 `"ipab.mcp"` 子通道封装为标准 MCP `Transport`；提供工具/视图/资源定义与基于 `context.get(context.appCid, path)` + `readBoundedStream` 的资产读取 | 不开 TCP/HTTP 端口，不依赖 `@ipab/open-sdk` 或 `@ipab/web-app-sdk` |
| **`@ipab/mcp-apps-sdk/view`**（视图入口）         | 前端桥接库                | 零额外运行时依赖的 MCP Apps `2026-01-26` 浏览器客户端（支持 `tools/call`、`resources/read`、宿主上下文、轮询与卸载确认）                                               | 不导入任何 `node:*` 模块、Open 类型或 CLI 代码                     |
| **`apps/cli`**（`IPAB Daemon` / `Session Shell`） | 虚拟 OS 内核 + 显示合成器 | 在 `ContextServer` 路径注册 `"ipab.mcp"` `KernelChannelHandler`，管理 `SessionRegistry`，提供单 Session 虚拟化 `Session Shell`、6 项协议保真修正与普通退出归因         | 不加载 App 业务模型，不向 `App View` 暴露全局或 Daemon 系统级 MCP  |
| **`@ipab/open-sdk`**（Phase 3 迁移）              | 领域应用框架              | Phase 3 负责改造为复用 Layer 0 + Layer 1；Phase 2 保持既有导出与 HTTP `OpenDescriptor` 兼容路径不破坏                                                                  | 本阶段不修改 `@ipab/open-sdk` 与 `open-note`                       |

### 6.2 开发者体验示意

#### 1) 普通 App Bundle（无输入 Content Bundle、零 Open 依赖、零 TCP 端口）

```typescript
// App 服务端入口（例如独立诊断/监控/工具 App）
import { getAppContext } from "@ipab/app-sdk";
import { defineMcpApp, startMcpApp } from "@ipab/mcp-apps-sdk";
import { z } from "zod";

const app = defineMcpApp({
  serverInfo: { name: "my-tool-app", version: "0.1.0" },
  views: [
    {
      resourceUri: "ui://my-tool-app/dashboard",
      name: "Dashboard",
      renderHtml: async (_ctx, { readAppAsset }) => {
        const bytes = await readAppAsset?.("dist/view.html");
        return new TextDecoder().decode(bytes);
      },
    },
  ],
  tools: [
    {
      name: "get_metrics",
      description: "Read current runtime metrics.",
      inputSchema: z.object({}).strict(),
      viewUri: "ui://my-tool-app/dashboard",
      visibility: ["model", "app"],
      handler: async () => ({
        content: [{ type: "text", text: "CPU 12%, Mem 45%" }],
        structuredContent: { cpu: 12, mem: 45 },
      }),
    },
  ],
});

// 直接复用通用 Node IPC 的 "ipab.mcp" 子通道接入 IPAB Daemon，不监听任何 TCP 端口
const running = await startMcpApp({
  context: getAppContext({ minAbiVersion: 1 }),
  mcpApp: app,
});
await running.closed;
```

```typescript
// App 视图脚本（打包为单文件内联 HTML）
import { connectMcpAppView } from "@ipab/mcp-apps-sdk/view";

const client = await connectMcpAppView({
  appInfo: { name: "my-tool-app", version: "0.1.0" },
  onToolResult: (result) => render(result.structuredContent),
});

// 直接使用 App 自己的原始工具名，无需感知 sessionId 或 session_ui_call
const fresh = await client.callTool("get_metrics", {});
render(fresh.structuredContent);
```

#### 2) `@ipab/open-sdk` 的复用方式

`@ipab/open-sdk` 依赖 `@ipab/app-sdk` 调用 `beginOpenSession` / `deriveBundle` /
`submitBundleResult` / `cancelOpenSession`，并在启动 `OpenSession` 后通过闭包将
`session.invoke`、`session.snapshot`、`session.checkpoint`、`session.finish`、`session.cancel`
组装为标准工具定义交给 `@ipab/mcp-apps-sdk`，同时传入
`metadata: { lifecycle: { kind: "open-v1" } }`。既保持类型安全（无需
`unknown as OpenSession`），也不在底层 SDK 中塞入可选的 Open 字段。

### 6.3 Phase 2 实施顺序与跨阶段衔接

1. **创建独立 `@ipab/mcp-apps-sdk`（`packages/mcp-apps-sdk`）**：实现基于
   `IpabChannel`（`"ipab.mcp"`）的标准 MCP
   `Transport`（`createIpabChannelTransport`）、Open 无关的 `defineMcpApp` /
   `createMcpAppServer` / `startMcpApp`、基于
   `context.get(context.appCid, path)` + `readBoundedStream`
   的资产读取，以及纯浏览器 `@ipab/mcp-apps-sdk/view` 客户端（零 `node:*`
   依赖、零 HTTP 监听端口）。
2. **`IPAB Daemon` 接入 `ContextServer` `"ipab.mcp"` 子通道**：在
   `SessionRegistry` 的 Daemon 托管子进程路径直接通过 `ContextServer` 注册
   `"ipab.mcp"` `KernelChannelHandler`，将对端 `KernelChannelEndpoint`
   封装为下游 MCP `Client` `Transport`，并保留旧版 HTTP `OpenDescriptor`
   兼容路径以不破坏现有 Open App（若同一 execution 同时出现 `"ipab.mcp"`
   与旧 Descriptor，按 `runId` 核验去重、冲突报错；`cli-daemon.ts` 与
   `daemon-api.ts` 代理路径维持 `enableChannels: false`）。
3. **补齐 `Session Shell` 与 `SessionRegistry`
   的 6 项协议保真修正**：落地第四节 4.3 列出的 6 项修正（`capabilities.extensions`、内层
   `ui/initialize`
   版本校验与能力交集协商、首帧输入/结果有界缓存与解包重放、`session_ui_fetch` /
   `session_ui_call` `_meta` 全链路保真、绑定会话 `resources/read` 转发 via
   `session_ui_read_resource` 与不支持方法明确报错、普通 `exec`
   可写性/Open 保存能力/正常退出归因拆解）以及 `Session Shell`
   离线自包含 CSP 校验与渐进增强回退。
4. **独立零端口非 Open 示例 App 与端到端验证**：提供一个仅依赖 `@ipab/app-sdk` +
   `@ipab/mcp-apps-sdk`、无输入 Content
   Bundle、零 TCP 端口的普通 App 示例与完整自动化测试；`@ipab/open-sdk` 与
   `open-note` 的迁移留待 Phase 3（`2026120909067f73`）。

---

## 七、已确认的架构共识与边界

1. **虚拟 OS 内核与三层 App ABI 分层**：`IPAB Daemon`
   作为虚拟内核，底层进程通信收拢为单一通用 Node IPC（通道 E，零 TCP 端口），按
   `@ipab/app-sdk`（Layer 0，Phase 1 已验收）→ `@ipab/mcp-apps-sdk`（Layer
   1，Phase 2 交付，走 `"ipab.mcp"` 子通道）→ `@ipab/open-sdk`（Layer 2，Phase
   3 迁移）严格单向分层。
2. **零双轨（不再支持 Web App）**：独立 `@ipab/mcp-apps-sdk` 只面向 MCP
   Apps，前端 UI 与 Agent 共享同一套 MCP 接口，不维护平行的 Web 桥接或 REST
   API。
3. **严格单 Session 虚拟化 MCP（无视图侧 `ipab/*` 命名空间）**：每个 `App View`
   只能访问标准 MCP Apps `ui/*` 宿主 `postMessage` 协议 + 所属 `App Process`
   后端声明的 MCP 工具/资源；严禁访问全局 IPAB MCP、直连 `IPAB Daemon`
   系统级 MCP（亦不提供 View 侧委托直连）或跨 Session 访问；系统级能力统一由
   `App Process` 通过 Layer 0（`capabilities` / `get`/`put` /
   `openChannel("ipab.sys.*")`）向内核申请并封装暴露。
4. **`Session Shell` 离线自包含 CSP 边界**：维持
   [SESSION_HOST_CSP](../../../../apps/cli/src/daemon-mcp-shell.ts)
   全空域策略，本期仅支持自包含离线视图（无外部网络域、无额外浏览器权限、无专属
   `domain`），超范围视图明确报错并回退为纯文本工具交互（`session_call`），不放宽固定
   `Session Shell` 的 CSP。
5. **6 项协议保真修正**：统一按第四节 4.3 落地，保证普通零端口 MCP
   App 与既有 Open App 在统一 `ipab mcp` 入口下行为一致。
