# 补充设计：Phase 1 — IPC 底层实现、版本协商与 `@ipab/app-sdk` 包边界

> **状态**：补充技术规格草案，配套 [Spec.md](./Spec.md)。
>
> 本文沉淀 [Spec.md](./Spec.md) 之外的工程实现细节：通用 IPC
> 子通道底层传输与内核挂接、ABI 版本协商与向后兼容，以及 `@ipab/app-sdk`
> 包边界与开发者入口。

---

## 一、通用 IPC 子通道底层实现细节

### 1.1 控制面复用与数据面事件帧（兼容既有 `version: 1`）

现有 [context.ts](../../../../apps/cli/src/context.ts) 与
[ipc.ts](../../../../apps/cli/src/ipc.ts) 在专用 Node IPC（通道 E，零 TCP
端口）上仅传输两类帧：

- 请求帧：`{ version: 1, id: number, operation: string, args: unknown }`
- 响应帧：`{ version: 1, id: number, result?: unknown, error?: string }`

`openChannel` 采用 **控制面复用既有 RPC + 数据面独立事件帧**
的最小增量扩展，不破坏既有请求/响应协议：

1. **控制面（走既有 Request/Reply RPC）**：
   - `channelOpen`：args 为
     `{ name: string, metadata?: Record<string, unknown> }`；成功返回
     `{ channelId: string, maxFrameBytes: number }`；失败返回带错误码的结构化错误。天然继承现有
     `AbortSignal` → `cancel` 取消链路。
   - `channelClose`：args 为 `{ channelId: string, reason?: string }`；幂等返回
     `null`。
   - 兼容扩展：在 `Reply` 上可选增加 `errorCode?: string`
     字段（老客户端忽略该字段，新客户端据此构造带精确 `code` 的
     `IpabAbiError`）。
2. **数据面（双端主动推送的通道事件帧，承载标准 JSON-RPC 2.0 消息）**：
   - 消息帧：`{ version: 1, kind: "channel.message", channelId: string, payload: JsonRpcMessage }`
   - 关闭通知帧：`{ version: 1, kind: "channel.close", channelId: string, reason?: string }`
   - `ContextServer.receive`（[ipc.ts](../../../../apps/cli/src/ipc.ts)）与
     `createContext` 的
     `receive`（[context.ts](../../../../apps/cli/src/context.ts)）先判别是否为通道事件帧，再回退到既有
     `requestFrame` / `Reply` 分支；仍对任意非法畸形帧执行 `fatal` 快速失败。

### 1.2 开源 npm 包直接复用说明

由于通道数据面直接传输标准 **JSON-RPC 2.0** 消息对象（`JsonRpcMessage`），Layer
0 不重复实现请求关联、通知路由、批量调用或协议编解码：

- Phase 2 的 `@ipab/mcp-apps-sdk` 可直接将 `IpabChannel` 适配到
  `@modelcontextprotocol/sdk` 的 `Transport` 接口（`start` / `send` /
  `onmessage` / `onclose` / `close`），直接复用官方 MCP Server/Client 能力；
- 其他基于 JSON-RPC 2.0 的上层协议或未来 `ipab.sys.*`
  系统控制面通道，同样可直接复用标准开源 JSON-RPC 2.0 npm 包（如
  `vscode-jsonrpc`、`json-rpc-2.0` 等）。

### 1.3 帧校验、背压、微缓冲与生命周期保活

- **单帧大小与序列化校验**：
  - 发送前校验负载为纯 JSON 对象（拒绝函数、`Symbol`、`BigInt`、循环引用或
    Node 内部句柄），并按 UTF-8 JSON 字节长度校验不超过 `maxFrameBytes`（默认
    **1 MiB = `1_048_576` 字节**，与 `inspectBundle`
    保持一致；内核通道处理器可声明更严上限但不得突破
    1 MiB 硬顶）；违规抛出 `CHANNEL_PAYLOAD_INVALID`。
  - _注：Phase 2 中单个 `ui://` 资源内联 HTML 需控制在 1
    MiB 以内，或由上层协议按需拆分资源加载。_
- **64 帧在途背压**：
  - 单条通道限制最大在途未刷出发送帧数为 **64**；超出时 `send()` 立即拒绝并抛出
    `CHANNEL_BACKPRESSURE`，防止慢消费端引发内存无限增长。
- **64 帧预监听微缓冲**：
  - `openChannel` 返回 `IpabChannel` 后，若内核在调用方注册首个 `onMessage`
    前已推入帧，通道实例暂存于上限为 **64 帧**的 FIFO
    微缓冲中（超出按协议违规关闭通道），首个监听器挂载后按序投递，避免竞态丢首帧。
- **事件循环保活（`port.ref()` / `port.unref()`）**：
  - 现有 [context.ts](../../../../apps/cli/src/context.ts) 仅按
    `pending.size > 0` 保活。引入子通道后更新为：当
    `pending.size > 0 || activeChannels.size > 0` 时保持
    `port.ref()`；仅当两者同时为
    `0` 时调用 `port.unref()`。普通短任务 App 仍可在完成后自动退出，而开启了
    `"mcp"` 等长连接通道的 App 会自然保活直至通道关闭。
- **取消与进程退出原子清理**：
  - 若 `channelOpen` 握手期间 `options.signal` 触发中止，App 侧发送 `cancel`
    帧；若内核恰好刚完成打开，按与 `read` 相同的后置中止清理逻辑（见
    [ipc.ts](../../../../apps/cli/src/ipc.ts)
    `ContextServer.receive`）立即触发该通道的关闭清理钩子，不泄漏资源。
  - 任意一端调用 `close(reason?)` 后同步置
    `closed = true`，发送关闭通知并幂等触发本地
    `onClose`，后续 `send()` 抛出 `CHANNEL_CLOSED`。
  - 当 `App Process` 退出、IPC `disconnect` 或内核调用 `ContextServer.close()`
    时，所有活跃通道原子标记关闭并通知内核处理器完成资源回收。

### 1.4 内核侧构造重构与通道注册钩子（`apps/cli`）

- **`ContextServer` / `ContextHandler` 构造参数收口**：
  - 当前 [ipc.ts](../../../../apps/cli/src/ipc.ts) 中 `ContextHandler`
    构造函数已累积 9 个位置参数，`ContextServer` 已累积 8 个位置参数。Phase 1
    在新增通道注册表时，将两者的可选配置参数重构为具名 `options`
    对象（如 `ContextServerOptions` /
    `ContextHandlerOptions`），避免位置参数继续膨胀。
- **权威身份与通道注册钩子**：
  - `openChannel` 不接受 App 自报 `appCid` 或
    `sessionId`；内核侧通道处理器直接从
    `ContextServer` 上下文获取权威 `appCid` 与执行会话绑定。
  - 通过可选 `channels?: ReadonlyMap<string, KernelChannelHandler>`
    注入通道处理器：

```ts
export interface KernelChannelEndpoint {
  readonly channelId: string;
  readonly name: string;
  readonly closed: boolean;
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(listener: (message: JsonRpcMessage) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface KernelChannelHandler {
  readonly maxFrameBytes?: number;
  readonly requiredCapability?: string;
  onOpen(
    endpoint: KernelChannelEndpoint,
    context: {
      readonly appCid: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
      readonly signal: AbortSignal;
    },
  ): Promise<void> | void;
}
```

- Phase 1 的单元测试与最小回环测试 App 通过注入测试用
  `KernelChannelHandler`（例如 `"echo"` 通道）验证开启、双向 JSON-RPC 2.0
  消息、1 MiB 边界、背压、取消、重复开启拒绝、权限拒绝与退出清理。
- Phase 2 的 `IPAB Daemon` 只需向同一注册表传入 `"mcp"` 处理器即可承载 MCP
  `Transport`，无需再修改 Layer 0 IPC 帧协议。

---

## 二、ABI 版本协商与向后兼容

### 2.1 初始化握手与降级探测

现状 [child.ts](../../../../apps/cli/src/child.ts) 在用户代码加载前调用
`initialize()`，向内核发送 `rpc("identity", null)` 并期望返回字符串 `appCid`。

升级后的握手流程保持完全向后兼容：

1. **新内核同时支持 `handshake` 与 `identity`**：
   - `handshake` RPC 返回结构化元信息：
     ```ts
     export interface KernelHandshakeResult {
       readonly abiVersion: 1;
       readonly appCid: string;
       readonly capabilities: readonly string[]; // 如 ["vfs", "output", "channels", "open-session"]
     }
     ```
   - `identity` RPC 继续保留并返回 `appCid` 字符串，确保任何旧版 `child.js`
     仍可正常工作。
2. **新 `child.ts` 初始化策略**：
   - 优先调用 `rpc("handshake", { clientAbiVersion: 1 })`；
   - 若遇到旧内核返回 `"Unknown context operation."` 错误，则优雅降级调用
     `rpc("identity", null)`，并在构造出的 `globalThis.ipab` 上设置
     `abiVersion: 0`、`capabilities: new Set(["vfs", "output", "open-session"])`（不含
     `"channels"`），调用 `openChannel` 时抛出
     `IpabAbiError("ABI_UNSUPPORTED")`。
3. **主版本不兼容保护**：
   - 若内核返回的 `abiVersion` 高于当前 `@ipab/app-sdk` 支持的主版本（当前支持
     `1`），`getAppContext({ minAbiVersion })` 或 `openChannel` 明确抛出
     `IpabAbiError("ABI_UNSUPPORTED")`，不静默降级，也不向 `stdout`
     写入诊断信息。

### 2.2 2×2 向后兼容矩阵

| 运行时 \ App                                       | 老 App（直接读 `globalThis.ipab`）                            | 新 App（通过 `@ipab/app-sdk`）                                                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **旧运行时**（无 `abiVersion` / 无 `openChannel`） | 原样工作                                                      | `getAppContext()` 可识别旧上下文（视为 `abiVersion: 0`），基础 VFS/Output/Open 方法可用；调用 `openChannel` 或要求 `minAbiVersion >= 1` 时明确抛出 `ABI_UNSUPPORTED`。 |
| **新运行时**（`abiVersion: 1`）                    | 零破坏，既有 VFS / Output / Open 顶层方法签名与行为完全不变。 | 完整支持 `abiVersion: 1`、`capabilities`、`openChannel` 与结构化 `IpabAbiError`。                                                                                      |

---

## 三、`@ipab/app-sdk` 包边界与开发者入口

### 3.1 包定位与依赖约束

- **工作区路径**：`packages/app-sdk`
- **包名**：`@ipab/app-sdk`（具体 npm 发布权限与名称可用性确认遵循项目发布规范，不在本阶段自动发布）
- **运行时依赖**：**零第三方运行时依赖**（`dependencies`
  为空），仅在类型层面依赖标准 Web Streams（`ReadableStream` /
  `AbortSignal`）与 TypeScript 内置类型，避免 Node 私有类型泄漏到公共 ABI 签名中。
- **Node 引擎要求**：`engines.node: ">=22.20.0"`，与仓库所有既有代码包保持一致。

### 3.2 无环依赖图（DAG）

```text
@ipab/app-sdk  (Layer 0：权威 ABI 类型 + 极薄运行时入口，零外部依赖)
   ▲
   ├── apps/cli                  (内核侧实现 ContextServer / child.ts，引用权威契约)
   ├── @ipab/mcp-apps-sdk        (Phase 2，Layer 1：复用 openChannel("mcp") 与 VFS)
   └── @ipab/open-sdk            (Phase 3，Layer 2：复用 IpabAppContext + IpabOpenSessionExtension)
```

`apps/cli` 依赖 `@ipab/app-sdk`，`@ipab/app-sdk` **绝不**反向依赖
`apps/cli`、`@ipab/bundle`、`@ipab/ipfs-store`、`@modelcontextprotocol/sdk`、`@ipab/open-sdk`
或 `@ipab/web-app-sdk`。

### 3.3 导出清单（`exports`）

主入口 `.`（`./dist/index.js` + `./dist/index.d.ts`）与 `./package.json`，与
[Spec.md](./Spec.md) 保持完全一致：

1. **权威类型导出**：
   - `IpabAppContext`、`IpabOutputSpace`、`BundleInspection`
   - `IpabOpenSessionExtension`
   - `IpabChannel`、`JsonRpcMessage`、`OpenChannelOptions`
   - `IpabAbiErrorCode`、`IPAB_ABI_VERSION`（常量
     `1`）、`IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES`（常量 `1_048_576`）
   - 全局声明增强（`declare global { var ipab: IpabAppContext | undefined; }`，明确标为可选以引导经由
     `getAppContext()` 校验）
2. **错误类**：
   - `IpabAbiError`（含 `code: IpabAbiErrorCode`）
3. **运行时辅助函数**（极薄、纯客户端侧，无 I/O 副作用）：
   - `hasAppContext(): boolean`：检测当前进程是否注入了有效的 `globalThis.ipab`
     上下文。
   - `getAppContext(options?: { minAbiVersion?: number }): IpabAppContext`：读取并校验
     `globalThis.ipab`；缺失或版本低于 `minAbiVersion` 时抛出
     `IpabAbiError("ABI_UNSUPPORTED")`。
   - `hasOpenExtension(context: IpabAppContext): context is IpabAppContext & IpabOpenSessionExtension`
   - `requireOpenExtension(context: IpabAppContext): IpabAppContext & IpabOpenSessionExtension`
   - `readBoundedStream(stream: ReadableStream<Uint8Array>, maxBytes: number, options?: { signal?: AbortSignal }): Promise<Uint8Array>`：统一有界、可取消的流读取辅助，消除
     `apps/cli` 与各上层 SDK 重复手写流读取逻辑。
4. **内部/运行时共享协议契约（供 `apps/cli` 复用）**：
   - 通道名校验（`isValidChannelName`）、载荷字节大小估算与帧判别等底层共享逻辑放在独立子路径（如
     `./protocol`），保持主入口 `.` 对 App 开发者极度简洁。
