# 核心设计：Phase 1 — `@ipab/app-sdk` Layer 0 最小内核 ABI 与 Syscall API 规格

> **状态**：已确认定稿（Phase 1 技术规格，待进入 test-scope）。
>
> **所属总追踪 Idea**：`202612090608be75`；**配套补充设计**（IPC
> 底层传输细节、ABI 版本协商、`@ipab/app-sdk`
> 包边界）：[Supplemental.md](./Supplemental.md)。

---

## 一、Layer 0 最小内核 ABI 全景与分层原则

### 1.1 本地微内核定位、Local Swarm OS 根域与 6 项核心 Syscall 全景

将 `IPAB Daemon`（及 `apps/cli` 进程执行器
[runtime.ts](../../../../apps/cli/src/runtime.ts) /
[ipc.ts](../../../../apps/cli/src/ipc.ts)）定位于**单机虚拟操作系统微内核（Local-Machine
Virtual OS
Microkernel）**，`App Process`（[child.ts](../../../../apps/cli/src/child.ts) +
App Bundle）视为用户态进程，`globalThis.ipab` 即用户态访问内核的 **Layer 0
最小 ABI**。

- **单机微内核边界（不耦合分布式执行）**：每个 Agent 控制其当前计算设备。跨设备的内容寻址数据同步天然是低频、容忍延迟的，而活体进程执行态是高频、实时敏感的；因此 Layer
  0
  **严禁**将分布式执行单元或远程进程调度耦合进内核 ABI。跨设备/多节点分布式编排属于构建在 OS 之上的上层应用或框架职责。
- **Local Swarm 与 Remote Swarm 的分层推论**：
  - **Local Swarm** 是升格后的**本地 OS 根域**（类比 Unix
    `/`），承载本地 OS 核心能力与活体运行时状态；
  - **Remote Swarms**
    是**挂载的协作域**，负责多设备、多成员之间的不可变内容寻址产物共享与协同。

Layer
0 基线只保留**极简、100% 正交、对上层交互协议、Bundle 格式与业务领域完全中立**的 4 组共
**6 项**核心原语：

| 分组                    | 核心条目（共 6 项）                    | 定位与核心职责                                                                                |
| ----------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------- |
| **A. 进程身份与能力**   | `abiVersion`、`appCid`、`capabilities` | 只读暴露破坏性 ABI 主版本、当前执行 App Bundle 的权威 CIDv1 与内核显式授予的能力集合。        |
| **B. VFS 内容寻址只读** | `get`                                  | 统一不可变 VFS 只读原语：按 CID 或 `ipab://<swarm>/<path>` 一步读取目录条目或惰性打开文件流。 |
| **C. 输出空间写入**     | `put`                                  | 统一追加式只写输出原语：向输出树流式写入字节流或零拷贝挂载已有 UnixFS CID，统一返回规范 CID。 |
| **D. 通用双向子通道**   | `openChannel`                          | 复用既有专用 Node IPC 按需建立承载标准 JSON-RPC 2.0 消息的逻辑双向通道，供上层协议复用。      |

> _注：既有 `inspectBundle` 耦合了 `.bundle.yaml` / `.bundle-type.yaml`
> 用户态格式解析（且受限于整树文件列表 1 MiB 上限），已移出 Layer
> 0 内核 ABI；既有底层原语 `readBlock`
> 暴露了 IPFS 原始 IPLD 块存储细节，与 VFS 抽象层级混杂且当前仅
> `bundles/swarm-explorer` 使用，已降级为可选扩展 `IpabRawBlockExtension`。既有
> `inspectBundle`、`readFile`、`readBlock`、`output.writeFile`、`output.link`
> 在运行时 `globalThis.ipab` 下均按方案 A 保持向后兼容（详见 2.2 与第三节）。_

### 1.2 默认基线 ABI 之外的边界与架构原则

以下能力明确留在默认 Layer 0 基线之外，由上层 SDK 或内核受控扩展承担：

- **Bundle 格式与元信息解析**：Artifact Bundle 解包、`.bundle.yaml` /
  `.bundle-type.yaml` 解析与
  `BundleInspection` 构造属于用户态文件格式职责（归属 `@ipab/bundle` 或基于
  `get` 构建的上层 SDK），OS 内核对 Bundle 格式保持完全中立。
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
export interface DirEntry {
  readonly name: string;
  readonly type: "file" | "directory";
  readonly cid: string;
  readonly size?: number;
}

export type VfsNode =
  | {
      readonly type: "file";
      readonly cid: string;
      readonly size?: number;
      readonly content: ReadableStream<Uint8Array>;
    }
  | {
      readonly type: "directory";
      readonly cid: string;
      readonly entries: readonly DirEntry[];
    };

export type OutputContent =
  ReadableStream<Uint8Array> | { readonly cid: string };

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
  // A. 进程身份与能力（3 项）
  readonly abiVersion: number;
  readonly appCid: string;
  readonly capabilities: ReadonlySet<string>;

  // B. VFS 内容寻址只读（1 项）
  get(
    target: string,
    path?: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VfsNode>;

  // C. 输出空间写入（1 项）
  put(
    path: string,
    content: OutputContent,
    options?: { readonly signal?: AbortSignal },
  ): Promise<string>;

  // D. 通用双向子通道（1 项）
  openChannel(name: string, options?: OpenChannelOptions): Promise<IpabChannel>;
}
```

> **安全相对路径规范（供 `get` 非空 `path` 与 `put`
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
    - 默认基线与宿主可选能力：`"vfs"`、`"output"`、`"channels"`（仅当活跃 IPC 宿主挂接双向通道路由器时声明）、`"open-session"`、`"raw-block"`；
    - 未来系统级能力：`"ipab.sys.<domain>"` 或细粒度
      `"ipab.sys.<domain>.<action>"`（例如
      `"ipab.sys.sessions"`、`"ipab.sys.sessions.read"`、`"ipab.sys.history"`、`"ipab.sys.daemon"`），与
      `ipab.sys.*`
      保留通道命名空间 100% 同构；默认不授予，由内核按进程信任/授权策略显式下发。
  - **授权模型**：
    - **基线模型**：采用
      **静态清单声明（`ipab.yaml`）+ 启动前由宿主/用户预授权**，内核在进程启动握手阶段通过只读
      `capabilities` 集合注入最终生效权限；未获授权的受控通道在调用
      `openChannel` 时以 `CHANNEL_FORBIDDEN` 拒绝。
    - **未来演进**：静态清单声明与运行时动态请求并不互斥——`ipab.yaml`
      作为能力声明上界，后续阶段可在不破坏 6 原语 Layer 0 ABI 的前提下，通过异步
      `openChannel` 握手审批或专用权限通道支持按需运行时审批。

> **DRY 正交边界（`abiVersion` vs. `capabilities`）**：`abiVersion`
> **仅**用于标识破坏性 ABI 主版本变更（当前固定为
> `1`），**绝不**用于编码可选特性或渐进扩展；所有可选能力、宿主模式差异及渐进特性探测均**必须**通过
> `capabilities` 完成，避免版本判断与特性探测职责重叠。

---

### 2.2 VFS 内容寻址只读 Syscall（`get`，1 项）

`get(target, path?, options?)`
将路径解析、目录枚举与文件流读取统一为单一不可变内容寻址原语，替代分离的目录/文件/引用三段式接口（既有
`inspectBundle` 亦已移出 Layer 0）。

#### `get(target, path?, options?)`

- **签名**：`get(target: string, path?: string, options?: { readonly signal?: AbortSignal }): Promise<VfsNode>`
- **入参与约束**：
  - `target`：非空字符串，长度 `1..2048` 字符，接受两类目标：
    1. **不可变规范 CID**：直接执行内容寻址读取（内核规范化为 CIDv1，非 v7 Swarm
       Root 时在当前执行生命周期内 retain）；
    2. **`ipab://<swarm>/<path>`
       URI**：内核将该 Swarm 当前 HEAD 下的路径解析为对应的 UnixFS 节点，并对非 v7
       Swarm Root 的解析结果在当前执行生命周期内自动 retain。
    - _内核中立边界_：Artifact Bundle 解包与 `.bundle.yaml` /
      `.bundle-type.yaml` 解析严格属于用户态职责（`@ipab/bundle`
      或上层 SDK），**不由**内核在 `get` 中隐式执行。
  - `path`：可选相对路径，用于定位 `target` 目录树下的子节点；省略或为 `""`
    时直接读取/检视 `target` 自身；非空时必须通过上述共用安全 `relativePath`
    校验。
- **返回语义（判别联合 `VfsNode`）**：
  - **目录节点**：`{ type: "directory", cid, entries }`
    - 返回单层目录的 `readonly DirEntry[]`（每项包含
      `name`、`type: "file" | "directory"`、`cid` 及可选
      `size`），避免整树递归膨胀，同时统一支持 v7 Swarm Root 目录浏览。
    - 单层目录响应体序列化后的 UTF-8 JSON 字节长度不得超过 **1 MiB（`1_048_576`
      字节）**；超出时内核拒绝返回。
  - **文件节点**：`{ type: "file", cid, size?, content: ReadableStream<Uint8Array> }`
    - **惰性打开读流（Lazy Stream Opening）**：`get()`
      返回时**不**占用内核读流并发槽位，直到调用方首次消费 `content` 触发
      `pull()` 时，才按不可变 `node.cid`
      确定性地向内核打开拉模式读流（`highWaterMark: 0`，最大 **64 KiB = `65536`
      字节**分块，与 `put` 共享同一进程 **32 条**活跃流并发上限，到达 EOF 或调用
      `cancel()` 时自动释放内核读游标与并发槽位）。
    - **零句柄泄漏**：若调用方仅需检视文件的 `type`、`cid`、`size`
      元信息而不读取 `content`，不会打开底层读流，也不会泄漏任何流句柄。
    - 单条读流不支持并发 `pull`（由 Web `ReadableStream` 拉模式天然保证串行）。
- **取消与错误**：
  - 支持 `options.signal`：在 `get()` 查找阶段已中止或中途触发中止时拒绝并抛出
    `OPERATION_ABORTED`；文件流惰性打开后触发 `options.signal` 或调用
    `content.cancel()`，自动向内核发送读取消、清理底层迭代器并释放并发槽位。
  - `target` 或 `path`
    非法、当前上下文解析器不可用、节点不存在、单层目录响应超过 1
    MiB 或流读取期间内核报错时，抛出 `OPERATION_FAILED`。

#### 移出基线说明：`inspectBundle` 移出内核，`readBlock` 降级为可选扩展 `IpabRawBlockExtension`

- **`inspectBundle` 移出 Layer
  0（OS 内核对 Bundle 格式保持中立）**：`.bundle.yaml` / `.bundle-type.yaml`
  解析属于用户态文件格式职责，应由 `@ipab/bundle` 或上层 SDK 基于 `get`
  实现，而非内置为内核 Syscall。按方案 A，运行时 `globalThis.ipab` 继续保留既有
  `inspectBundle` 方法以保证老 App 100% 向后兼容；`@ipab/app-sdk` 的
  `IpabAppContext` 不包含 `inspectBundle`，且 `@ipab/app-sdk` **不导出**
  `BundleInspection`，使 Layer 0 与 Bundle 元信息 schema 彻底解耦。
- **`readBlock` 降级为可选扩展
  `IpabRawBlockExtension`**：直接读取原始 IPLD 块暴露了底层 IPFS 存储实现细节，与基于路径的 VFS
  `get` 处于不同抽象层级，且仓库中当前仅 `bundles/swarm-explorer`
  存在消费需求。按方案 A，运行时 `globalThis.ipab` 继续保留 `readBlock` 并在
  `capabilities` 中声明 `"raw-block"`；`@ipab/app-sdk` 不将其纳入
  `IpabAppContext` 默认基线，而是收口为可选底层扩展
  `IpabRawBlockExtension`（详见第三节）。其底层契约保持不变：`cid`
  须为规范 CIDv1（`CID.parse(cid).toV1().toString() === cid`），`options.maxBytes`
  为 `1..65536` 安全整数（默认 `65536`），超限拒绝不截断，支持
  `options.signal`。

---

### 2.3 输出空间写入 Syscall（`put`，1 项）

`put(path, content, options?)` 直接作为 `IpabAppContext`
顶层方法（不为单一方法额外包装嵌套对象；`path`
为指向当前执行唯一输出树的安全相对路径，语义无歧义），采用**追加式只写树（append-only
output tree）**模型，刻意不暴露
`rm`、`ls`、`stat`
等可变目录探查/删除接口，确保 App 输出行为确定、无隐式读后改写依赖。

> **与 `IpabOpenSessionExtension.deriveBundle` 的职责边界**：`put`
> 面向**流式、进程退出即提交的产物输出树**（适用于批处理 App 与单次产出），而
> `IpabOpenSessionExtension.deriveBundle` 面向
> **Open 长会话中的多 Checkpoint 增量派生与结果提交**；两者正交互补，Phase
> 1 不引入第三套重叠写入 API。

#### `put(path, content, options?)`

- **签名**：`put(path: string, content: OutputContent, options?: { readonly signal?: AbortSignal }): Promise<string>`
- **入参与约束**：
  - `path`：必须通过安全相对路径校验。
  - `content`（`OutputContent`）：由内容提供者形态决定写入方式，统一返回落盘/挂载后的规范
    **UnixFS CID** 字符串：
    1. **`ReadableStream<Uint8Array>`（流式写入）**：所有产出的分块必须是
       `Uint8Array` 实例；按最大 **64 KiB（`65536` 字节）**
       切片顺序写入内核输出空间，严格执行
       **1-in-flight 背压**（前一块经内核消费确认后再发下一块），与 `get`
       的文件读流共享同一进程
       **32 条**活跃流并发上限；写入完成并落盘后返回该文件对应的规范 UnixFS
       CID。若进程退出时仍有未完成写流，内核将标记输出失败（`OUTPUT_PENDING`）并中止提交。
    2. **`{ readonly cid: string }`（零拷贝挂载）**：使用显式标记对象（刻意不接受裸
       `string`，避免调用方误将纯文本字符串当作 CID 传入）；在输出空间目标路径**零拷贝**挂载已存在于内容存储中的有效 UnixFS 文件或目录子树 CID，不重复传输或重切片字节内容，并返回该节点的规范 UnixFS
       CID。
- **取消与错误**：
  - 支持 `options.signal`：流式写入任意阶段中止、流元素非 `Uint8Array`
    或写入失败时，自动取消 reader、向内核发送写取消并标记输出失败；零拷贝挂载在内核处理完成瞬间触发中止时，内核自动将输出标记为失败避免幽灵提交。
  - 取消抛出 `OPERATION_ABORTED`，其余校验或执行失败抛出 `OPERATION_FAILED`。

---

### 2.4 通用双向子通道（`openChannel`，1 项）

- **签名**：`openChannel(name: string, options?: OpenChannelOptions): Promise<IpabChannel>`
- **传输与协议复用原则**：
  - `openChannel` 直接复用 `apps/cli` 既有的专用 Node IPC
    通道（通道 E，零 TCP 端口），在通道上承载标准 **JSON-RPC
    2.0 消息**（`JsonRpcMessage`）。
  - Layer 0 不发明新的自定义 RPC 语义层；上层 SDK（如 Phase 2
    `@ipab/mcp-apps-sdk`）可直接将 `IpabChannel` 适配到现有开源 npm
    包（如 `@modelcontextprotocol/sdk` 的 `Transport` 或标准 JSON-RPC 2.0
    库），实现零重复造轮子；同时天然满足未来 `ipab.sys.*`
    系统控制面通道的请求/响应与双向通知交互形态。
  - **大二进制载荷数据面分离**：JSON-RPC
    2.0 通道仅承载结构化控制消息与元数据，大体积二进制载荷通过 JSON-RPC 传递
    **CID** 引用，并经由 VFS `get` / `put` 完成流式字节传输。
- **API 级硬约束**：
  1. **通道命名白名单与单一 `ipab.*` 顶层命名空间治理**：`name` 须匹配
     `^[a-z][a-z0-9._-]{0,63}$`。IPAB 仅占用**唯一一个顶层命名空间
     `ipab.*`**，所有非 `ipab.*`
     名称完全开放给自定义宿主或第三方厂商扩展注册；请求任意未注册通道名均返回
     `CHANNEL_UNSUPPORTED`：

     | 通道命名空间                          | 归属与定位                                                                                                  | 权限与注册治理                                                                                                   |
     | ------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
     | `ipab.mcp`                            | IPAB 桥接的标准 MCP Apps 协议通道（JSON-RPC 2.0）                                                           | 内置通道，Phase 2 由 Daemon Session Shell 注册                                                                   |
     | `ipab.sys.<domain>`                   | IPAB 本地系统控制面（如未来 `ipab.sys.daemon`、`ipab.sys.sessions`、`ipab.sys.swarms`、`ipab.sys.history`） | 内置通道，**默认拒绝**，需显式授予与通道名同构的 capability；Phase 1 仅保留前缀                                  |
     | `ipab.ext.<name>`                     | IPAB 可选内核扩展协议（如未来 `ipab.ext.open`）                                                             | 内置通道；Phase 1 仅保留前缀                                                                                     |
     | `ipab.test.<name>`                    | IPAB 回环与集成测试通道（如 Phase 1 的 `ipab.test.echo`）                                                   | **仅由测试宿主注入**，生产 Daemon 永不注册                                                                       |
     | 非 `ipab.*`（推荐 `<vendor>.<name>`） | 自定义宿主 / 嵌入式场景的第三方扩展通道                                                                     | 由自定义宿主通过 `KernelChannelHandler`（可选 `requiredCapability`）自由注册；未注册时返回 `CHANNEL_UNSUPPORTED` |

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

### 2.5 进程级优雅关闭决策（不纳入 Layer 0 v1）

经评估，Layer 0 v1 **不新增**进程级 `readonly shutdownSignal: AbortSignal`
原语：

- **Node.js 信号接管副作用**：在 [child.ts](../../../../apps/cli/src/child.ts)
  中无条件注册 `process.on("SIGTERM")` / `process.on("SIGINT")`
  会抑制 Node.js 默认的立即终止行为，导致未监听该信号的普通批处理 App 在收到终止信号后挂起，直至宿主触发 2 秒
  `SIGKILL` 超时强杀。
- **v1 退出与取消机制**：单次 Syscall 取消继续由调用级 `AbortSignal`
  表达，长连接会话关闭由 `IpabChannel.onClose`
  通知，进程级终止继续沿用宿主进程信号语义。

---

### 2.6 统一结构化错误模型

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

| 错误码                    | 典型触发场景                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `ABI_UNSUPPORTED`         | 缺失 `globalThis.ipab`、ABI 主版本不兼容、旧运行时无 `get` / `openChannel` 或缺失所需扩展。 |
| `CHANNEL_UNSUPPORTED`     | 内核未注册目标通道处理器，或当前执行模式不支持该通道。                                      |
| `CHANNEL_FORBIDDEN`       | 内核识别该通道（如 `ipab.sys.*`），但当前进程未获对应 capability 授权。                     |
| `CHANNEL_ALREADY_OPEN`    | 同一进程内同名逻辑子通道已处于活跃状态。                                                    |
| `CHANNEL_CLOSED`          | 向已关闭或正在关闭的 `IpabChannel` 调用 `send()`。                                          |
| `CHANNEL_PAYLOAD_INVALID` | 通道消息非有效 JSON 对象、不可序列化或超过单帧大小上限（默认 1 MiB）。                      |
| `CHANNEL_BACKPRESSURE`    | 单通道在途未刷出消息数超过背压上限。                                                        |
| `OPERATION_ABORTED`       | 调用被 `AbortSignal` 取消。                                                                 |
| `OPERATION_FAILED`        | 参数校验失败、VFS/Output 执行失败或内核返回一般性执行错误。                                 |

---

## 三、可选扩展与既有特权挂点的归属（方案 A）

基于最新
`main`（`bb30605`）现状，[context.ts](../../../../apps/cli/src/context.ts)
的 `AppContext` 顶层除上述 6 项 Layer 0 基线原语（`get`、`put`、`openChannel`
为本阶段新增）外，还平铺了四类遗留或扩展能力：

- **遗留 VFS 与 Output 写入方法（4 个方法）**：`inspectBundle`（耦合
  `.bundle.yaml` / `.bundle-type.yaml` 解析，移出 Layer 0 由用户态基于 `get`
  替代）、`readFile`（由 `get` 惰性文件流替代）、`output.writeFile` 与
  `output.link`（由顶层 `put` 统一替代）；
- **底层 IPLD 原始块读取（1 个方法）**：`readBlock`（当前仅服务
  `bundles/swarm-explorer`）；
- **Open 结果协议（5 个方法）**：`beginOpenSession`、`deriveBundle`、`submitBundleResult`、`cancelOpenSession`、`reportOpenSession`；
- **既有特权系统挂点**：`explorerRead`（服务 `bundles/swarm-explorer`）与
  `systemConsole`（服务 `bundles/system-console`，含
  `query` / `refresh` / `closePreview` / `closeCommit`）。

为在**保持 Layer 0 `IpabAppContext`
洁净**的同时实现**既有 App 零破坏**，采用**方案 A**：

1. **运行时保持顶层向后兼容**：`apps/cli` 注入的 `globalThis.ipab`
   运行时对象继续暴露既有
   `inspectBundle`、`readFile`、`readBlock`、`output.writeFile`、`output.link`（与新增顶层
   `put` 零冲突共存）、Open 5 方法与 `explorerRead` / `systemConsole` 挂点，并在
   `capabilities` 中按宿主支持情况包含
   `"open-session"` 与 `"raw-block"` 显式声明扩展可用性；既有 Open App、
   `swarm-explorer`、`system-console` 以及依赖既有 VFS /
   Output 方法的存量 App 无需改动即可继续运行。
2. **SDK 类型与能力探测严格分层**：
   - `@ipab/app-sdk` 导出的核心接口 `IpabAppContext`
     **仅包含第二节定义的 6 项正交 Layer 0 基线原语**，不包含
     `inspectBundle`、`readFile`、`readBlock`、`output.writeFile`、`output.link`、Open
     方法或任何特定特权挂点；且 `@ipab/app-sdk` **不导出** `BundleInspection`
     等 Bundle 格式 DTO；
   - **Open 结果协议扩展**拆分为 `IpabOpenSessionExtension`（含可选
     `reportOpenSession?`），配套类型守卫与断言函数：
     - `hasOpenExtension(context: IpabAppContext): context is IpabAppContext & IpabOpenSessionExtension`
     - `requireOpenExtension(context: IpabAppContext): IpabAppContext & IpabOpenSessionExtension`（缺失时抛出
       `IpabAbiError("ABI_UNSUPPORTED")`）
   - **底层原始块扩展**拆分为 `IpabRawBlockExtension`（声明
     `readBlock(cid: string, options?: { readonly signal?: AbortSignal; readonly maxBytes?: number }): Promise<Uint8Array>`），配套类型守卫与断言函数：
     - `hasRawBlockExtension(context: IpabAppContext): context is IpabAppContext & IpabRawBlockExtension`
     - `requireRawBlockExtension(context: IpabAppContext): IpabAppContext & IpabRawBlockExtension`（缺失时抛出
       `IpabAbiError("ABI_UNSUPPORTED")`）
3. **停止顶层特权 RPC 扩张**：自本阶段起，不再向 `globalThis.ipab`
   顶层新增任何特权或专用系统 RPC；未来新增系统级能力以及后续对
   `systemConsole` / `explorerRead` 的收敛迁移，统一经由 `capabilities` 授权 +
   `openChannel("ipab.sys.*")` 承载。

---

## 四、关键设计决策与收口结论

| 决策议题                                            | 收口结论                                                                                                                                                                                                 | 核心依据                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 微内核与 Swarm 分层定位**                      | `IPAB Daemon` 为单机虚拟 OS 微内核；Local Swarm 为 OS 根域，Remote Swarm 为挂载协作域。                                                                                                                  | 跨设备内容寻址同步低频容忍延迟，活体执行态高频实时敏感；分布式编排留在 OS 之上的应用/框架层。                                                                                                                                                            |
| **2. `readBlock` 移出基线**                         | 移出 `IpabAppContext`，降级为可选扩展 `IpabRawBlockExtension`。                                                                                                                                          | 原始 IPLD 块读取泄漏 IPFS 存储细节、与 VFS `get` 抽象混杂且仅 `swarm-explorer` 使用；方案 A 保留运行时兼容与 `"raw-block"` 能力声明。                                                                                                                    |
| **3. VFS 统一为单一 `get(target, path?)`**          | 用单一 `get` 替代 `inspectBundle` / `resolve` / `listDir` / `readFile`，文件流惰性打开，Bundle/Artifact 解析归用户态（Layer 0 全表收口至 6 项正交原语）。                                                | 内核对 `.bundle.yaml` / `.bundle-type.yaml` 格式保持完全中立；单层目录枚举消除 1 MiB 整树膨胀并支持 v7 Swarm Root；惰性读流仅在首次 `pull()` 时按 `node.cid` 占用流槽位，检视元数据零句柄泄漏。                                                          |
| **4. Output 统一并提升为顶层 `put(path, content)`** | 将 `put` 直接提升至 `IpabAppContext` 顶层（不额外包装单方法嵌套对象），统一替代 `output.writeFile` + `output.link`（`OutputContent` 区分 `ReadableStream<Uint8Array>` 与 `{ cid }`），保持追加式只写树。 | 单一方法无需额外嵌套包装，`put(path, ...)` 指向唯一输出树无歧义，且与运行时遗留 `globalThis.ipab.output.{writeFile, link}` 零冲突共存；标记对象 `{ cid }` 杜绝纯文本误传，统一返回规范 UnixFS CID，与 `IpabOpenSessionExtension.deriveBundle` 边界清晰。 |
| **5. 进程级优雅关闭原语**                           | Layer 0 v1 **不引入** `shutdownSignal: AbortSignal`。                                                                                                                                                    | 在 `child.ts` 无条件挂接 `SIGTERM`/`SIGINT` 会抑制 Node 默认退出，导致未监听的批处理 App 挂起至 2s `SIGKILL` 超时；沿用调用级 `AbortSignal` 与通道 `onClose`。                                                                                           |
| **6. `IpabChannel` 消息载体**                       | 统一承载标准 JSON-RPC 2.0（`JsonRpcMessage`），大二进制载荷经 VFS CID + `get` / `put` 传递。                                                                                                             | 同时满足 Phase 2 MCP Apps（`@modelcontextprotocol/sdk` `Transport`）与未来 `ipab.sys.*` 控制面请求/响应及双向通知。                                                                                                                                      |
| **7. 单一 `ipab.*` 顶层通道命名空间**               | IPAB 仅占用唯一顶层命名空间 `ipab.*`（`ipab.mcp`、`ipab.sys.<domain>`、`ipab.ext.<name>`、`ipab.test.<name>`），非 `ipab.*` 全部开放给自定义宿主/第三方扩展。                                            | 避免 IPAB 内置通道挤占多个顶层名称；`ipab.sys.*` 默认拒绝并与 capability 同构授权，`ipab.test.*` 仅测试宿主注入、生产永不注册，未注册通道统一返回 `CHANNEL_UNSUPPORTED`。                                                                                |
