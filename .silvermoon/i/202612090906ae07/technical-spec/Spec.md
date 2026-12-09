# 核心设计：Phase 1 — `@ipab/app-sdk` 最小内核 ABI 与通用 IPC 信道

> **状态**：技术规格草案，待用户审阅确认（未实施业务代码变更）。
>
> **所属总追踪 Idea**：`202612090608be75`；**配套补充设计**：[Supplemental.md](./Supplemental.md)。
>
> 本文逐条回应 [research-scope/Spec.md](../research-scope/Spec.md) 中已勾选
> `[x]` 的 3 项核心关注问题；未勾选 `[ ]`
> 的 2 项工程落地问题（ABI 版本协商与向后兼容、`@ipab/app-sdk`
> 包边界与开发者入口）沉淀在 [Supplemental.md](./Supplemental.md)。

---

## 一、最小内核 syscall 集合边界

### 1.1 虚拟 OS 内核模型下的分层原则

将 `IPAB Daemon`（及 `apps/cli` 进程执行器
[runtime.ts](../../../../apps/cli/src/runtime.ts) /
[ipc.ts](../../../../apps/cli/src/ipc.ts)）视为虚拟操作系统内核，`App Process`（[child.ts](../../../../apps/cli/src/child.ts) +
App Bundle）视为用户态进程，`globalThis.ipab` 即用户态访问内核的 **Layer 0
ABI（类似 `libc` syscall 表）**。

Layer 0 只保留**最小、不可再分、对上层交互协议与业务领域完全中立**的 4 类原语：

| 类别                      | Layer 0 syscall / 属性                                                                                     | 职责与边界约束                                                                                                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **进程身份与 ABI 元信息** | `readonly abiVersion: number`<br>`readonly appCid: string`<br>`readonly capabilities: ReadonlySet<string>` | 暴露权威的当前执行 App Bundle CID、整数 ABI 主版本（当前为 `1`）与内核已启用能力集合；只读不可篡改。                                                                                                                                                           |
| **VFS 只读访问**          | `inspectBundle(reference, options?)`<br>`readBlock(cid, options?)`<br>`readFile(rootCid, path, options?)`  | 受控的内容寻址读取。保留现有安全边界：`reference` 1..2048 字符、`inspectBundle` 响应 ≤ 1 MiB、`readBlock` 要求规范 v1 CID 且 `maxBytes` ∈ `1..65536`、`readFile` 强制相对安全路径并以 64 KiB 分块拉模式 `ReadableStream<Uint8Array>` 返回（流并发总数 ≤ 32）。 |
| **输出空间写入**          | `output.writeFile(path, stream, options?)`<br>`output.link(path, unixfsCid, options?)`                     | 写入当前执行的受控输出空间。`writeFile` 按 64 KiB 分块 + 1-in-flight `ByteQueue` 背压写入，返回写入后的 UnixFS CID；`link` 在输出目录中建立指向已有 UnixFS CID 的引用。                                                                                        |
| **通用双向 IPC**          | `openChannel(name, options?)`                                                                              | 在既有专用 Node IPC（通道 E）之上按需开启协议中立的逻辑双向子通道，零 TCP 端口；供 Phase 2 `@ipab/mcp-apps-sdk` 及未来其他协议层复用。                                                                                                                         |

### 1.2 坚决留在默认基线 ABI 之外的能力

以下能力明确排除在 Layer
0 默认基线 ABI 之外，由上层 SDK、独立执行方或受控系统扩展承担：

- **交互协议语义**：MCP JSON-RPC 2.0、MCP `Transport`、MCP Apps `ui/*`
  协议（归属 Phase 2 `@ipab/mcp-apps-sdk`）。
- **Web 与前端视图**：回环 HTTP 服务器、HTML 模板渲染、浏览器 DOM /
  `postMessage` 桥接（归属 `@ipab/mcp-apps-sdk/view` 或既有
  `@ipab/web-app-sdk`）。
- **业务领域模型**：Open 文档加载、编辑事务、Checkpoint 管理、Finish /
  Cancel 编排（归属 Phase 3 `@ipab/open-sdk`）。
- **非受控宿主资源与跨会话系统控制面**：普通 App 默认严禁直接访问宿主机文件系统路径、网络套接字，默认也不授予跨 Session 查询、History 审计或全局 Daemon/Swarm 控制面权限；系统级 App（如
  `daemon-status` 面板）对全局状态的访问必须通过**内核显式授予的 capability 与
  `ipab.*`
  保留命名空间子通道**按最小权限开放，而不复用基于不可变内容寻址（CID）的 VFS 接口（具体系统能力协议与 App
  manifest 申请/审批机制留待后续独立 Idea 演进，不扩大 Phase 1 实现范围）。

### 1.3 统一错误契约

Layer 0 定义结构化错误类 `IpabAbiError`（继承 `Error`，含只读
`code: IpabAbiErrorCode`），替代调用方依赖易碎错误文案字符串匹配：

- `ABI_UNSUPPORTED`：运行时缺失 `globalThis.ipab`、缺失所需能力（如旧运行时无
  `openChannel`）或 ABI 主版本不兼容。
- `CHANNEL_UNSUPPORTED`：内核未注册该名称的通道处理器，或当前执行模式不支持该通道。
- `CHANNEL_FORBIDDEN`：内核识别该通道（例如 `ipab.sys.*`
  系统保留通道），但当前进程未被授予对应的系统 capability（默认拒绝）。
- `CHANNEL_ALREADY_OPEN`：当前进程内同名通道已处于活跃状态，拒绝重复开启。
- `CHANNEL_CLOSED`：向已关闭或正在关闭的通道发送消息。
- `CHANNEL_PAYLOAD_INVALID`：消息负载不可序列化、类型不合法或超过单帧大小上限。
- `CHANNEL_BACKPRESSURE`：单通道在途未刷出发送消息数超过队列上限。
- `OPERATION_ABORTED` / `OPERATION_FAILED`：被 `AbortSignal`
  取消或内核侧执行失败。

---

## 二、Open 结果协议与既有特权挂点在内核 ABI 中的归属

### 2.1 决策：采用方案 A（运行时保顶层兼容 + 类型与能力探测分层）

基于最新
`main`（`bb30605`）现状，[context.ts](../../../../apps/cli/src/context.ts) 的
`AppContext` 顶层除通用 VFS/Output 外，还平铺了两类非通用能力：

- **Open 结果协议**（5 个方法）：`beginOpenSession`、`deriveBundle`、`submitBundleResult`、`cancelOpenSession`、`reportOpenSession`；
- **既有特权系统 App 挂点**：`explorerRead`（服务 `bundles/swarm-explorer`）与
  `systemConsole`（服务 `bundles/system-console`，含
  `query`/`refresh`/`closePreview`/`closeCommit`）。

为同时满足 **“Layer 0 最小 ABI 洁净、不再继续向顶层堆砌特权 RPC”** 与
**“既有 App（含 Open
App、`swarm-explorer`、`system-console`）零破坏”**，采用以下分层方案：

1. **运行时对象保持向后兼容**：
   - `apps/cli` 注入的 `globalThis.ipab`
     对象在运行时**继续保留**上述既有顶层方法，并通过 `capabilities` 包含
     `"open-session"` 显式声明 Open 结果协议支持。
   - 任何不升级的既有 Open App、`swarm-explorer` 与 `system-console`
     行为 100% 不变。
2. **TypeScript 类型与能力探测严格分离**：
   - `@ipab/app-sdk` 导出的核心接口 `IpabAppContext`
     **不包含**上述 Open 方法，也不包含 `explorerRead` / `systemConsole`
     等特定应用挂点；普通 Node App 与 `@ipab/mcp-apps-sdk`
     看到的只有纯净的 Layer 0 syscall。
   - Open 结果协议独立定义为可选内核扩展接口 `IpabOpenSessionExtension`（含可选
     `reportOpenSession?`），并配套提供类型守卫与断言入口：
     - `hasOpenExtension(context: IpabAppContext): context is IpabAppContext & IpabOpenSessionExtension`
     - `requireOpenExtension(context: IpabAppContext): IpabAppContext & IpabOpenSessionExtension`（缺失时抛出
       `IpabAbiError("ABI_UNSUPPORTED")`）
3. **未来内核扩展与特权迁移的统一模式**：
   - 自本阶段起，不再向 `globalThis.ipab`
     顶层新增专用系统 RPC；未来新增系统级能力以及后续对 `systemConsole` /
     `explorerRead` 的收敛迁移，均统一通过 `capabilities` 授权 +
     `openChannel("ipab.sys.*")` 保留命名空间子通道承载。

---

## 三、中性 IPC 逻辑子通道原语 `openChannel` 设计

### 3.1 用户态接口契约

```ts
export type IpabChannelPayload =
  | null
  | boolean
  | number
  | string
  | readonly IpabChannelPayload[]
  | { readonly [key: string]: IpabChannelPayload };

export interface OpenChannelOptions {
  /** 仅用于内核通道握手的可选只读元数据（须可 JSON 序列化，受帧上限约束） */
  readonly metadata?: Readonly<Record<string, IpabChannelPayload>>;
  /** 用于取消 openChannel 握手阶段 */
  readonly signal?: AbortSignal;
}

export interface IpabChannel {
  /** 内核分配的进程内唯一通道标识 */
  readonly channelId: string;
  /** 通道逻辑名称，如 "mcp" 或测试用 "echo" */
  readonly name: string;
  /** 当前通道是否已关闭 */
  readonly closed: boolean;
  /** 向内核对端发送单条完整消息；等待底层 IPC 写入完成，遵循背压限制 */
  send(payload: IpabChannelPayload): Promise<void>;
  /** 订阅内核对端推送的消息；返回取消订阅函数 */
  onMessage(listener: (payload: IpabChannelPayload) => void): () => void;
  /** 订阅通道关闭事件（主动关闭、对端关闭或 IPC 断开均触发一次）；返回取消订阅函数 */
  onClose(listener: (reason?: string) => void): () => void;
  /** 幂等关闭通道，通知内核对端释放资源 */
  close(reason?: string): Promise<void>;
}
```

### 3.2 IPC 帧协议扩展（兼容既有 `version: 1`）

现有 [context.ts](../../../../apps/cli/src/context.ts) 与
[ipc.ts](../../../../apps/cli/src/ipc.ts) 在专用 Node IPC 上仅传输两类帧：

- 请求帧：`{ version: 1, id: number, operation: string, args: unknown }`
- 响应帧：`{ version: 1, id: number, result?: unknown, error?: string }`

本设计采用 **控制面复用 RPC + 数据面独立事件帧**
的最小增量扩展，不改变既有请求/响应帧格式：

1. **控制面（走既有 Request/Reply RPC）**：
   - `channelOpen`：args 为
     `{ name: string, metadata?: Record<string, IpabChannelPayload> }`；成功返回
     `{ channelId: string, maxFrameBytes: number }`；失败返回带错误码的结构化错误。天然继承现有
     `AbortSignal` → `cancel` 取消链路。
   - `channelClose`：args 为 `{ channelId: string, reason?: string }`；幂等返回
     `null`。
2. **数据面（双端主动推送的通道事件帧）**：
   - 消息帧：`{ version: 1, kind: "channel.message", channelId: string, payload: IpabChannelPayload }`
   - 关闭通知帧：`{ version: 1, kind: "channel.close", channelId: string, reason?: string }`
   - `ContextServer.receive`（[ipc.ts](../../../../apps/cli/src/ipc.ts)）与
     `createContext` 的
     `receive`（[context.ts](../../../../apps/cli/src/context.ts)）先判别是否为通道事件帧，再回退到既有
     `requestFrame` / `Reply` 分支；仍对任意非法畸形帧执行 `fatal` 快速失败。
   - 同时保留兼容扩展：在 `Reply` 上可选增加 `errorCode?: string`
     字段（老客户端忽略该字段，新客户端据此构造带精确 `code` 的
     `IpabAbiError`）。

### 3.3 命名、保留命名空间、冲突与权限约束

- **命名白名单**：`name` 须匹配
  `^[a-z][a-z0-9._-]{0,63}$`；非法名称在 App 侧与内核侧均直接拒绝。
- **保留命名空间与能力约定**：
  - `ipab.*`（如未来的
    `ipab.sys.sessions`、`ipab.sys.history`、`ipab.sys.daemon`）为 IPAB 内核保留的通道命名空间，普通协议通道（如
    `"mcp"`）或测试通道（如 `"echo"`）不得占用该前缀。
  - `capabilities` 采用规范化的点分命名：基线能力为
    `"vfs"`、`"output"`、`"channels"`、`"open-session"`；未来系统级能力采用
    `"sys.<domain>.<action>"`（如
    `"sys.sessions.read"`、`"sys.history.read"`、`"sys.daemon.status"`），由内核按进程信任/授权策略显式下发。
- **内核显式授权与错误区分**：内核按通道名查找已注册的
  `ChannelHandler`；未注册该通道时返回
  `CHANNEL_UNSUPPORTED`；已注册但当前进程未获授权（缺少所需 capability）时返回
  `CHANNEL_FORBIDDEN`。未调用 `openChannel`
  的普通 App 不会触发任何通道处理器初始化。
- **单通道冲突语义**：同一 `App Process` 内，每个 `name` 同时最多允许
  **1 条**活跃通道；若已有同名活跃通道，再次调用 `openChannel(name)`
  必须拒绝并返回 `CHANNEL_ALREADY_OPEN`（旧通道关闭并完成清理后可重新开启）。
- **宿主掌握权威身份**：`openChannel` 不接受 App 自报 `appCid` 或
  `sessionId`；内核侧通道处理器直接从 `ContextServer` 上下文获取权威 `appCid`
  与执行会话绑定。

### 3.4 负载约束、单帧大小上限与背压

- **负载类型**：仅允许纯 JSON 可序列化数据（`IpabChannelPayload`），严禁传递函数、`Symbol`、`BigInt`、循环引用或 Node 内部句柄。发送前执行序列化与大小校验，非法负载同步/异步抛出
  `CHANNEL_PAYLOAD_INVALID`。
- **单帧大小上限**：默认单帧上限为 **1 MiB（`1_048_576` 字节，按 UTF-8
  JSON 字节长度计）**，与现有 `inspectBundle` 1
  MiB 边界保持一致；内核侧注册特定通道处理器时可声明更严格的单帧上限（通过
  `channelOpen` 响应的 `maxFrameBytes`
  回传给 App 侧强制执行，但不得突破内核全局硬上限）。
  - _注：Phase 2 中单个 `ui://` 资源内联 HTML 需控制在 1
    MiB 以内，或由上层协议按需拆分资源加载。_
- **背压与并发控制**：
  - 单条通道限制最大在途未刷出发送帧数为 **64**；超过时 `send()` 立即拒绝并抛出
    `CHANNEL_BACKPRESSURE`，避免慢消费端导致内存无限增长。
  - 若 `channelOpen` 握手期间 `options.signal` 触发中止，App 侧发送 `cancel`
    帧；若此时内核恰好刚完成打开，内核侧按与 `read` 相同的后置中止清理逻辑（见
    [ipc.ts](../../../../apps/cli/src/ipc.ts)
    `ContextServer.receive`）立即调用该通道处理器的关闭清理钩子，不泄漏资源。

### 3.5 生命周期、事件循环保活与原子清理

- **事件循环保活（`ref` / `unref`）**：
  - 现有 [context.ts](../../../../apps/cli/src/context.ts) 仅在
    `pending.size > 0` 时调用 `port.ref()`。
  - 引入子通道后，保活条件更新为：`pending.size > 0 || activeChannels.size > 0`
    时保持 `port.ref()`；仅当两者同时为 `0` 时调用
    `port.unref()`。这样短任务普通 App 执行完后依然自动退出，而打开了 `"mcp"`
    等长连接子通道的 App 会自然保活直至通道关闭。
- **消息投递顺序与无丢失**：
  - `openChannel` 返回 `IpabChannel` 后，若内核在调用方注册 `onMessage`
    之前已推入帧，通道实例在首个 `onMessage`
    监听器挂载前做有界微缓冲（上限 64 帧，超出按协议违规关闭通道），挂载首个监听器后按 FIFO 顺序同步/微任务投递，避免竞态丢首帧。
- **双端原子清理**：
  - 任意一端调用 `close(reason?)` 后，标记
    `closed = true`，向对端发送关闭通知，幂等触发本地所有 `onClose` 监听器，后续
    `send()` 抛出 `CHANNEL_CLOSED`。
  - 当 `App Process` 退出、IPC `disconnect` 或内核执行 `ContextServer.close()`
    时，所有活跃通道同步标记关闭并通知对应内核通道处理器完成清理（包括中止未完成回调与释放会话句柄）。

### 3.6 内核侧通道注册钩子（`apps/cli`）

Phase 1 在 [ipc.ts](../../../../apps/cli/src/ipc.ts) 的 `ContextServer` /
`ContextHandler` 中增加协议中立的通道注册表参数（可选
`channels?: ReadonlyMap<string, KernelChannelHandler>`）：

```ts
export interface KernelChannelEndpoint {
  readonly channelId: string;
  readonly name: string;
  readonly closed: boolean;
  send(payload: IpabChannelPayload): Promise<void>;
  onMessage(listener: (payload: IpabChannelPayload) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface KernelChannelHandler {
  readonly maxFrameBytes?: number;
  onOpen(
    endpoint: KernelChannelEndpoint,
    context: {
      readonly appCid: string;
      readonly metadata?: Readonly<Record<string, IpabChannelPayload>>;
      readonly signal: AbortSignal;
    },
  ): Promise<void> | void;
}
```

- Phase 1 的单元测试与最小回环测试 App 通过注入测试用
  `KernelChannelHandler`（例如 `"echo"` 通道）验证全套开启、双向消息、1
  MiB 边界、背压、取消、重复开启拒绝与退出清理。
- Phase 2 的 `IPAB Daemon` 只需在创建 `ContextServer` 时向同一注册表传入 `"mcp"`
  处理器即可无缝承载 MCP `Transport`，无需再改动 Layer 0 IPC 帧协议。
