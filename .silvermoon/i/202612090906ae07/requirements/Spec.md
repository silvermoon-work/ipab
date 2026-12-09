# 需求规格：Phase 1 — `@ipab/app-sdk` 最小内核 ABI 与通用 IPC 信道

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 状态：需求草案，待用户确认。

## 问题背景

把 `IPAB Daemon` 视作虚拟操作系统内核后，当前所有运行在 IPAB 下的 Node
App 共享注入的
`globalThis.ipab`（[apps/cli/src/context.ts](../../../../apps/cli/src/context.ts)），但该内核 ABI 存在三个基础缺口：

1. **没有独立的权威底座包**：`AppContext`
   定义在 CLI 内部，普通 App 与各上层 SDK（`open-sdk`、`web-app-sdk`
   等）只能各自手写对齐类型，缺乏统一的版本协商与错误契约。
2. **内核 syscall 与特定场景语义混杂**：通用文件读写/输出能力与 Open 专属结果协议（`beginOpenSession`、`deriveBundle`、`submitBundleResult`、`cancelOpenSession`）平铺在同一对象上，边界未分层。
3. **缺少协议中立的双向通信原语**：内核与用户态之间虽已有专用 Node
   IPC，但只支持固定 RPC，尚未提供类似 socket/pipe 的通用逻辑子通道原语（如
   `openChannel`），导致上层交互协议（如 MCP Apps）被迫另开回环 TCP 端口。

## 目标与预期结果

1. 确立 `IPAB Daemon`（虚拟 OS 内核）与
   `App Process`（用户态程序）之间最小、稳定、可演进的 **Layer 0 内核 ABI**。
2. 提供极薄的通用基础包
   **`@ipab/app-sdk`**（零 MCP、零 Open、零 Web 依赖），让任意普通 Node
   App 都能直接以类型安全方式访问内核能力。
3. 在既有专用 Node IPC 上提供**协议中立的双向逻辑子通道原语**，使 Phase 2 的
   `@ipab/mcp-apps-sdk`
   等上层框架可以直接复用同一条 IPC 信道承载协议流量，无需监听额外 TCP 端口。

## 范围与非目标

### 范围

- 梳理并界定 Layer
  0 最小内核 syscall 集合：进程身份、ABI 版本协商、VFS 文件系统读写（`readFile`、`readBlock`、`inspectBundle`）、输出空间（`output`）、取消与错误模型。
- 明确 Open 结果协议（`beginOpenSession` / `deriveBundle` / `submitBundleResult`
  /
  `cancelOpenSession`）在内核 ABI 中的归属与扩展机制（内核内置可选扩展 vs 通用能力声明）。
- 定义通用 IPC 逻辑子通道原语（命名、开启/关闭、消息帧界限、并发/背压、冲突与清理语义），并在
  `apps/cli` 内核侧（`ContextServer` /
  `ContextHandler`）提供协议中立的通道注册与路由钩子（供回环测试通道及 Phase
  2 注册 `"mcp"` 通道复用，不内置 MCP 业务处理器）。
- 明确 `@ipab/app-sdk` 的导出结构、运行时获取方式（如
  `getAppContext()`）以及与旧版运行时（无 `abiVersion`
  / 无子通道）的双向向后兼容策略。

### 非目标

- 本阶段**不实现** `@ipab/mcp-apps-sdk`、MCP
  `Transport`、MCP 业务通道处理器、视图侧协议或
  `Session Shell` 改造（归属 Phase 2：`202612090906962a`）。
- 本阶段**不迁移**
  `@ipab/open-sdk`、`@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk`
  的业务层（归属 Phase 3：`2026120909067f73`）。
- 不引入非 Node 语言的跨语言 ABI 实现（但需在协议语义上避免不必要的 Node 私有绑定，为未来留出空间）。

## 验收标准

1. **权威底座包可用**：`@ipab/app-sdk` 零 MCP / Open / Web 依赖，成为 `apps/cli`
   运行时与 App 侧共享的唯一 `IpabAppContext` 契约来源。
2. **向后兼容零破坏**：新运行时上既有普通 App 与既有 Open
   App（不调用新子通道）行为完全不变；`@ipab/app-sdk`
   在仅提供既有基础能力的旧运行时上仍可正常访问基础上下文，不破坏老能力。
3. **通用 IPC 子通道验证通过**：至少通过一个不依赖 MCP 的最小回环测试 App，验证
   `openChannel`
   的开启、双向消息收发、帧界限保护、取消、重复开启拒绝以及进程退出时的原子清理。
4. **版本协商明确可测**：旧运行时缺失新能力（如调用 `openChannel`
   时）或 ABI 主版本不兼容时，`@ipab/app-sdk` 返回明确可诊断的
   `ABI_UNSUPPORTED` 错误，不静默降级或污染 `stdout`。
