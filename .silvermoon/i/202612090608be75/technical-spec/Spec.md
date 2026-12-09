# 核心设计：IPAB App SDK Hierarchy 与最小内核 ABI（总览）

> 状态：总追踪架构总览；详细技术规格分别沉淀于各阶段子 Idea：
>
> - **Phase
>   1（`202612090906ae07`）**：[Layer 0 `@ipab/app-sdk` 最小内核 ABI](../../202612090906ae07/technical-spec/Spec.md)（首要推进）
> - **Phase
>   2（`202612090906962a`）**：[Layer 1 `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化](../../202612090906962a/technical-spec/Spec.md)（已沉淀前期架构调研初稿）
> - **Phase
>   3（`2026120909067f73`）**：[Layer 2 既有 App SDK 收敛与迁移](../../2026120909067f73/technical-spec/Spec.md)

## 顶层架构共识

1. **虚拟 OS 内核模型**：`IPAB Daemon`
   充当虚拟操作系统内核（IPFS/Bundle 读写为 VFS 文件系统层、`SessionRegistry`
   为进程管理层、Node IPC 通道 E 为用户态 ↔ 内核 syscall 通道、`Session Shell`
   为面向 `Agent Host` 的显示合成器）。
2. **6 个核心执行方 + 5 条信道（A–E）**：在人、Agent 与 IPAB App 通过 MCP / MCP
   Apps 协作的主链路中，执行方严格统一为
   `Agent Host`、`MCP Proxy`、`IPAB Daemon`、`App Process`、`Session Shell`、`App View`；`IPAB Daemon`
   与 `App Process` 之间只保留单一通用 Node IPC 信道（零 TCP 端口）。
3. **三层单向 App SDK Hierarchy**：
   - **Layer
     0（`@ipab/app-sdk`）**：最小通用内核 ABI（进程身份、VFS 读写、输出空间、中性
     `openChannel` 原语），零 MCP / Open / Web 依赖。
   - **Layer 1（`@ipab/mcp-apps-sdk`）**：零双轨（无 Web App）MCP
     Apps 交互层，基于 Layer 0 `openChannel("mcp")` 封装标准 MCP `Transport`
     与纯浏览器 `/view` 客户端，由 `IPAB Daemon` + `Session Shell`
     按 Session 虚拟化隔离。
   - **Layer 2（`@ipab/open-sdk` 等既有 SDK）**：`@ipab/open-sdk` 复用 Layer 0 +
     Layer 1，专注文档编辑/Checkpoint/Finish；明确 `@ipab/web-app-sdk` 与
     `@ipab/bundle-viewer-sdk` 的长期定位。
