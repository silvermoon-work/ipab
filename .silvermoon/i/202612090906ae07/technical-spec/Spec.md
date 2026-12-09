# 核心设计：Phase 1 — `@ipab/app-sdk` Layer 0 最小内核 ABI 与 Syscall API 规格

> **状态**：技术规格草案，待逐项审阅确认（未实施业务代码变更）。
>
> **所属总追踪 Idea**：`202612090608be75`；**配套补充设计**（IPC
> 底层传输细节、ABI 版本协商、`@ipab/app-sdk`
> 包边界）：[Supplemental.md](./Supplemental.md)。

---

## 一、Layer 0 最小内核 ABI 全景与分层原则

### 1.1 虚拟 OS 内核模型与 9 项核心 Syscall 全景

将 `IPAB Daemon`（及 `apps/cli` 进程执行器
[runtime.ts](../../../../apps/cli/src/runtime.ts) /
[ipc.ts](../../../../apps/cli/src/ipc.ts)）视为虚拟操作系统内核，`App Process`（[child.ts](../../../../apps/cli/src/child.ts) +
App Bundle）视为用户态进程，`globalThis.ipab` 即用户态访问内核的 **Layer 0
最小 ABI**。

Layer 0 只保留**最小、不可再分、对上层交互协议与业务领域完全中立**的 4 组共 9
项核心原语：

| 分组                    | 核心条目（共 9 项）                      | 定位与核心职责                                                                              |
| ----------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| **A. 进程身份与能力**   | `abiVersion`、`appCid`、`capabilities`   | 只读暴露 ABI 主版本、当前执行 App Bundle 的权威 CIDv1 与内核显式授予的能力集合。            |
| **B. VFS 内容寻址只读** | `inspectBundle`、`readBlock`、`readFile` | 基于不可变内容寻址（CID）的受控只读访问：解析 Bundle 元信息、读有界原始块、拉模式读文件流。 |
| **C. 输出空间写入**     | `output.writeFile`、`output.link`        | 向当前执行的追加式输出树写入文件流或零拷贝挂载已有 UnixFS CID。                             |
| **D. 通用双向子通道**   | `openChannel`                            | 复用既有专用 Node IPC 按需建立承载标准 JSON-RPC 2.0 消息的逻辑双向通道，供上层协议复用。    |

### 1.2 默认基线 ABI 之外的边界与架构原则

以下能力明确留在默认 Layer 0 基线之外，由上层 SDK 或内核受控扩展承担：

- **交互协议语义**：MCP `Transport`、MCP Apps `ui/*` 协议与工具/资源注册（归属
  Phase 2 `@ipab/mcp-apps-sdk`）。
- **Web 与前端视图**：回环 HTTP 服务器、HTML 模板渲染、浏览器 DOM /
  `postMessage` 桥接（归属 `@ipab/mcp-apps-sdk/view` 或既有
  `@ipab/web-app-sdk`）。
- **业务领域模型**：Open 文档加载、编辑事务、Checkpoint 管理、Finish / Cancel
  编排（归属 Phase 3 `@ipab/open-sdk`）。
- **宿主机原始资源与跨会话系统控制面**：普通 App
  默认严禁访问宿主机任意文件路径、网络套接字，也不默认授予跨 Session 查询、History
  审计或全局 Daemon/Swarm 控制面权限。

> **不可变内容寻址 VFS 与动态系统控制面分离原则**：VFS 原语（B 组）仅处理基于
> CID 的**不可变内容寻址数据**，天然幂等、可缓存、无跨会话副作用；而动态系统状态查询与控制（如
> Daemon 状态、Session 列表、History 审计）属于**可变、有权限边界的系统控制面**，必须通过内核显式授予的
> `capabilities` + `openChannel("ipab.sys.*")`
> 保留命名空间子通道按最小权限开放，绝不混入 VFS 接口，也不再向
> `globalThis.ipab`
> 顶层平铺特权 RPC。

---

## 二、Layer 0 核心 Syscall 详细 API 定义

### 2.0 权威 TypeScript 接口总览

```ts
export interface BundleInspection {
  readonly targetCid: string;
  readonly cid: string;
  readonly title: string;
  readonly description: string;
  readonly entry: string;
  readonly contentType: string;
  readonly schemaCid: string;
  readonly files: readonly string[];
  readonly swarm?: string;
}

export interface IpabOutputSpace {
  writeFile(
    path: string,
    stream: ReadableStream<Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<string>;
  link(
    path: string,
    unixfsCid: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
}

export type JsonRpcMessage = Readonly<Record<string, unknown>>;

export interface OpenChannelOptions {
  /** 可选只读握手元数据（须可 JSON 序列化，受单帧上限约束） */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** 取消 openChannel 握手阶段 */
  readonly signal?: AbortSignal;
}

export interface IpabChannel {
  readonly channelId: string;
  readonly name: string;
  readonly closed: boolean;
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(listener: (message: JsonRpcMessage) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface IpabAppContext {
  // A. 进程身份与能力
  readonly abiVersion: number;
  readonly appCid: string;
  readonly capabilities: ReadonlySet<string>;

  // B. VFS 内容寻址只读
  inspectBundle(
    reference: string,
    options?: { readonly signal?: AbortSignal; readonly swarm?: string },
  ): Promise<BundleInspection>;
  readBlock(
    cid: string,
    options?: { readonly signal?: AbortSignal; readonly maxBytes?: number },
  ): Promise<Uint8Array>;
  readFile(
    rootCid: string,
    path: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;

  // C. 输出空间写入
  readonly output: IpabOutputSpace;

  // D. 通用双向子通道
  openChannel(name: string, options?: OpenChannelOptions): Promise<IpabChannel>;
}
```

> **安全相对路径规范（供 `readFile` / `output.writeFile` / `output.link`
> 共用）**：对应
> [space-path.ts](../../../../apps/cli/src/space-path.ts) 的 `relativePath`
> 校验——非空且长度 `1..1024` 字符，使用 `/` 分隔目录段；禁止反斜杠 `\`、百分号
> `%`、ASCII 控制字符（`< 32` 或 `127`）、非法文件名字符
> `:*?"<>|`；禁止空段（前导/尾随/连续 `/`）、`.`、`..` 以及以句点 `.`
> 或空格结尾的段。

---

### 2.1 进程身份与能力

- **`readonly abiVersion: number`**
  - **语义**：内核声明的整数 ABI 主版本号，当前规范固定为
    `1`（兼容旧运行时降级探测时为
    `0`，详见 [Supplemental.md](./Supplemental.md)）。
  - **约束**：只读属性，用户态不可篡改。
- **`readonly appCid: string`**
  - **语义**：当前执行 App
    Bundle 的权威规范 CIDv1 字符串，由内核在初始化阶段注入。
  - **错误行为**：若在上下文未完成初始化前读取，抛出
    `OPERATION_FAILED`（或宿主初始化异常）。
- **`readonly capabilities: ReadonlySet<string>`**
  - **语义**：内核为当前进程显式启用的能力集合，供 SDK 与 App 做特性探测。
  - **命名规范**：采用小写点分标识：
    - 默认基线能力：`"vfs"`、`"output"`、`"channels"`、`"open-session"`；
    - 未来系统级能力：`"sys.<domain>.<action>"`（例如
      `"sys.sessions.read"`、`"sys.history.read"`、`"sys.daemon.status"`），默认不授予，由内核按进程信任/授权策略显式下发。

---

### 2.2 VFS 内容寻址只读 Syscall

#### `inspectBundle(reference, options?)`

- **签名**：`inspectBundle(reference: string, options?: { signal?: AbortSignal; swarm?: string }): Promise<BundleInspection>`
- **入参与约束**：
  - `reference`：非空字符串，长度 `1..2048`
    字符（支持 CID 或 Swarm 内引用，由内核解析）。
  - `options.swarm`：可选字符串，长度 `≤ 2048`
    字符；缺省使用当前执行默认 Swarm。
- **返回语义**：返回权威解析后的 `BundleInspection`，包含
  `targetCid`、`cid`、`title`、`description`、`entry`、`contentType`、`schemaCid`、`files`
  以及可选 `swarm`。对于非 Swarm
  Root（v7）的普通 Bundle，内核在当前执行生命周期内自动
  retain `targetCid` 与 `cid`。
- **限制与边界**：序列化后的 `BundleInspection` 响应体 UTF-8 字节长度不得超过
  **1 MiB（`1_048_576` 字节）**；超出时内核拒绝返回。
- **取消与错误**：支持 `options.signal`，已中止或中途触发中止时拒绝并抛出
  `OPERATION_ABORTED`；参数非法、当前上下文不支持解析或响应超限时抛出
  `OPERATION_FAILED`。

#### `readBlock(cid, options?)`

- **签名**：`readBlock(cid: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<Uint8Array>`
- **入参与约束**：
  - `cid`：必须为精确的**规范 CIDv1** 字符串（满足
    `CID.parse(cid).toV1().toString() === cid`）。
  - `options.maxBytes`：可选安全整数，范围 **`1..65536`**，默认 **`65536`**（64
    KiB）。
- **返回语义**：返回该 CID 对应的原始块字节 `Uint8Array`，保证
  `byteLength <= maxBytes`。
- **限制与边界**：块实际大小超过 `maxBytes` 时由内核直接拒绝，不返回截断数据。
- **取消与错误**：支持 `options.signal`（取消抛出 `OPERATION_ABORTED`）；CID
  非规范 v1、`maxBytes` 越界、块不存在或块超限时抛出 `OPERATION_FAILED`。

#### `readFile(rootCid, path, options?)`

- **签名**：`readFile(rootCid: string, path: string, options?: { signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>`
- **入参与约束**：
  - `rootCid`：有效的 UnixFS 目录根 CID（内核规范化为 CIDv1 并校验其为 UnixFS
    目录）。
  - `path`：必须通过上述安全相对路径校验，且指向目录树中的常规 UnixFS
    文件（拒绝目录节点）。
- **返回语义**：返回**拉模式（pull-based）**
  `ReadableStream<Uint8Array>`（`highWaterMark: 0`），按需以最大
  **64 KiB（`65536` 字节）**
  分块从内核拉取数据，到达 EOF 时关闭流并释放内核读游标。
- **限制与边界**：
  - 同一进程内活跃读流 + 正在打开读流 + 活跃写流的总并发上限为
    **32**；超出时拒绝打开。
  - 单条读流不支持并发 `pull`（由 Web `ReadableStream` 拉模式天然保证串行）。
- **取消与错误**：
  - 传入已中止的 `options.signal` 或打开过程中触发中止：立即撤销内核读流并抛出
    `OPERATION_ABORTED`。
  - 流已返回后触发 `options.signal` 或调用
    `stream.cancel()`：自动向内核发送读取消清理底层迭代器并释放并发槽位；读取期间内核报错会终止流并触发清理。

---

### 2.3 输出空间写入 Syscall（`output`）

`output` 采用**追加式只写树（append-only output tree）**模型，刻意不暴露
`rm`、`ls`、`stat`
等可变目录探查/删除接口，确保 App 输出行为确定、无隐式读后改写依赖。

#### `output.writeFile(path, stream, options?)`

- **签名**：`output.writeFile(path: string, stream: ReadableStream<Uint8Array>, options?: { signal?: AbortSignal }): Promise<string>`
- **入参与约束**：
  - `path`：必须通过安全相对路径校验。
  - `stream`：`ReadableStream<Uint8Array>`，所有产出的分块必须是 `Uint8Array`
    实例。
- **返回语义**：将流按最大 **64 KiB（`65536` 字节）**
  切片顺序写入内核输出空间，写入完成并落盘后返回该文件对应的 **UnixFS CID**
  字符串。
- **限制与边界**：
  - 严格执行 **1-in-flight 背压**：前一个 64
    KiB 分块被内核消费确认后才发送下一块，防止慢落盘导致内存堆积。
  - 与 `readFile` 共享同一进程 **32 条**活跃流并发上限。
  - 若进程退出时仍有未完成写流，内核将标记输出失败（`OUTPUT_PENDING`）并中止提交。
- **取消与错误**：支持 `options.signal`；任意阶段中止、流元素非
  `Uint8Array`
  或写入失败时，自动取消 reader、向内核发送写取消并标记输出失败，拒绝 Promise（取消抛出
  `OPERATION_ABORTED`，其余抛出 `OPERATION_FAILED`）。

#### `output.link(path, unixfsCid, options?)`

- **签名**：`output.link(path: string, unixfsCid: string, options?: { signal?: AbortSignal }): Promise<void>`
- **入参与约束**：
  - `path`：必须通过安全相对路径校验。
  - `unixfsCid`：已存在于内容存储中的有效 UnixFS CID 字符串。
- **返回语义**：在输出空间目标路径**零拷贝**挂载指向 `unixfsCid`
  的目录项，不重复传输或重切片字节内容。
- **取消与错误**：支持
  `options.signal`；若在内核处理完成瞬间触发中止，内核自动将输出标记为失败避免幽灵提交。

---

### 2.4 通用双向子通道（`openChannel`）

- **签名**：`openChannel(name: string, options?: OpenChannelOptions): Promise<IpabChannel>`
- **传输与协议复用原则**：
  - `openChannel` 直接复用 `apps/cli` 既有的专用 Node IPC
    通道（通道 E，零 TCP 端口），在通道上承载标准 **JSON-RPC
    2.0 消息**（`JsonRpcMessage`）。
  - Layer 0 不发明新的自定义 RPC 语义层；上层 SDK（如 Phase 2
    `@ipab/mcp-apps-sdk`）可直接将 `IpabChannel` 适配到现有开源 npm
    包（如 `@modelcontextprotocol/sdk` 的 `Transport` 或标准 JSON-RPC 2.0
    库），实现零重复造轮子。
- **API 级硬约束**：
  1. **通道命名白名单与保留命名空间**：`name` 须匹配
     `^[a-z][a-z0-9._-]{0,63}$`；`ipab.*`
     为内核保留命名空间（如未来系统控制面通道
     `ipab.sys.*`），普通协议通道（如 `"mcp"`）或测试通道（如
     `"echo"`）不得占用。
  2. **同名通道单活冲突**：同一进程内，每个 `name` 同时最多允许
     **1 条**活跃通道；重复调用
     `openChannel(name)` 必须拒绝并抛出
     `CHANNEL_ALREADY_OPEN`（旧通道关闭清理后可重开）。
  3. **未支持与无权限严格区分**：内核未注册该通道或当前运行模式不支持时抛出
     `CHANNEL_UNSUPPORTED`；内核识别该通道但当前进程缺少对应 `capabilities`
     授权时抛出 `CHANNEL_FORBIDDEN`。
  4. **单帧大小硬上限**：默认单条消息 UTF-8 JSON 字节长度上限为 **1
     MiB（`1_048_576`
     字节）**（内核特定处理器可进一步收紧，不可突破）；不可序列化或超限负载抛出
     `CHANNEL_PAYLOAD_INVALID`。
- **取消与生命周期**：`options.signal` 仅取消握手打开阶段；通道建立后通过
  `channel.close(reason?)` 幂等关闭，对端关闭或 IPC 断开时触发 `onClose`。底层
  IPC 帧封装、背压上限、预监听微缓冲、`port.ref()`/`port.unref()` 保活及内核侧
  `KernelChannelHandler` 注册机制见 [Supplemental.md](./Supplemental.md)。

---

### 2.5 统一结构化错误模型

Layer 0 定义结构化错误类 `IpabAbiError`（继承 `Error`，含只读
`code: IpabAbiErrorCode`），避免调用方依赖易碎的错误文案匹配：

```ts
export type IpabAbiErrorCode =
  | "ABI_UNSUPPORTED"
  | "CHANNEL_UNSUPPORTED"
  | "CHANNEL_FORBIDDEN"
  | "CHANNEL_ALREADY_OPEN"
  | "CHANNEL_CLOSED"
  | "CHANNEL_PAYLOAD_INVALID"
  | "CHANNEL_BACKPRESSURE"
  | "OPERATION_ABORTED"
  | "OPERATION_FAILED";

export class IpabAbiError extends Error {
  readonly code: IpabAbiErrorCode;
  constructor(code: IpabAbiErrorCode, message: string, options?: ErrorOptions);
}
```

| 错误码                    | 典型触发场景                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `ABI_UNSUPPORTED`         | 缺失 `globalThis.ipab`、ABI 主版本不兼容、旧运行时无 `openChannel` 或缺失所需扩展。 |
| `CHANNEL_UNSUPPORTED`     | 内核未注册目标通道处理器，或当前执行模式不支持该通道。                              |
| `CHANNEL_FORBIDDEN`       | 内核识别该通道（如 `ipab.sys.*`），但当前进程未获对应 capability 授权。             |
| `CHANNEL_ALREADY_OPEN`    | 同一进程内同名逻辑子通道已处于活跃状态。                                            |
| `CHANNEL_CLOSED`          | 向已关闭或正在关闭的 `IpabChannel` 调用 `send()`。                                  |
| `CHANNEL_PAYLOAD_INVALID` | 通道消息非有效 JSON 对象、不可序列化或超过单帧大小上限（默认 1 MiB）。              |
| `CHANNEL_BACKPRESSURE`    | 单通道在途未刷出消息数超过背压上限。                                                |
| `OPERATION_ABORTED`       | 调用被 `AbortSignal` 取消。                                                         |
| `OPERATION_FAILED`        | 参数校验失败、VFS/Output 执行失败或内核返回一般性执行错误。                         |

---

## 三、Open 结果协议与既有特权挂点的归属（方案 A）

基于最新
`main`（`bb30605`）现状，[context.ts](../../../../apps/cli/src/context.ts)
的 `AppContext` 顶层除上述 Layer 0 原语外，还平铺了两类既有能力：

- **Open 结果协议（5 个方法）**：`beginOpenSession`、`deriveBundle`、`submitBundleResult`、`cancelOpenSession`、`reportOpenSession`；
- **既有特权系统挂点**：`explorerRead`（服务 `bundles/swarm-explorer`）与
  `systemConsole`（服务 `bundles/system-console`，含
  `query` / `refresh` / `closePreview` / `closeCommit`）。

为在**保持 Layer 0 `IpabAppContext`
洁净**的同时实现**既有 App 零破坏**，采用**方案 A**：

1. **运行时保持顶层向后兼容**：`apps/cli` 注入的 `globalThis.ipab`
   运行时对象继续保留上述 Open 5 方法与 `explorerRead` / `systemConsole`
   挂点，并在 `capabilities` 中包含 `"open-session"` 显式声明 Open
   结果协议支持；既有 Open App、`swarm-explorer`、`system-console`
   无需改动即可继续运行。
2. **SDK 类型与能力探测严格分层**：
   - `@ipab/app-sdk` 导出的核心接口 `IpabAppContext`
     **仅包含第二节定义的 9 项 Layer
     0 原语**，不包含 Open 方法或任何特定特权挂点；
   - Open 结果协议独立拆分为可选扩展接口 `IpabOpenSessionExtension`（含可选
     `reportOpenSession?`），配套提供类型守卫与断言函数：
     - `hasOpenExtension(context: IpabAppContext): context is IpabAppContext & IpabOpenSessionExtension`
     - `requireOpenExtension(context: IpabAppContext): IpabAppContext & IpabOpenSessionExtension`（缺失时抛出
       `IpabAbiError("ABI_UNSUPPORTED")`）
3. **停止顶层特权 RPC 扩张**：自本阶段起，不再向 `globalThis.ipab`
   顶层新增任何特权或专用系统 RPC；未来新增系统级能力以及后续对
   `systemConsole` / `explorerRead` 的收敛迁移，统一经由 `capabilities` 授权 +
   `openChannel("ipab.sys.*")` 承载。

---

## 四、待讨论的审阅检查点

供逐项核对与定稿讨论的 4 个关键问题：

1. **`inspectBundle` 在 Layer 0 的形态**：`inspectBundle` 当前直接保留既有
   `BundleInspection` 结构（含 `swarm` 解析与 1 MiB 响应上限），是否确认作为
   Layer 0 基线原语保持不变，还是需要对返回字段做进一步收敛？
2. **`output` 最小只写集合**：`output` 仅提供 `writeFile` +
   `link`（保持追加式只写树，不暴露
   `rm`/`ls`/`stat`），是否完全覆盖未来 MCP App 与普通批处理 App 的输出需求？
3. **进程级优雅关闭信号**：Layer 0 当前通过单次调用 `AbortSignal` 与通道
   `onClose` 表达取消/断开，是否需要额外增加进程级优雅关闭原语（如
   `readonly shutdownSignal: AbortSignal`），还是继续交由通道关闭与进程信号处理？
4. **`IpabChannel` 消息类型定位**：将 `IpabChannel` 定位为承载标准 JSON-RPC
   2.0 消息（`JsonRpcMessage`）以直接对接 `@modelcontextprotocol/sdk` 等开源
   npm 包，是否同时满足未来 `ipab.sys.*` 系统控制面通道的交互形态？
