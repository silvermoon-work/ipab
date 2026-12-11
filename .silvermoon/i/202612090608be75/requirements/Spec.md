# 需求规格：规范化 IPAB App SDK Hierarchy 与最小内核 ABI（总追踪）

> 状态：总追踪需求定稿（Phase 1–3 均已在 `main`
> 完成并验收，汇总于本总追踪闭环）。
>
> 关联既有 Idea：`202612061518b5b5`（`open-sdk-mcp-apps`）、`202612071003a689`（`daemon-mcp-server`）。

## 问题背景

随着 `IPAB Daemon`
演进为统一的常驻控制面，IPAB 的整体形态已经非常接近一个**虚拟操作系统内核**：

- **VFS 文件系统层**：IPFS / Bundle 读写与输出空间；
- **进程管理层**：`SessionRegistry` 与 App Execution 生命周期托管；
- **用户态 ↔ 内核通道**：父子进程间的专用 Node IPC（`globalThis.ipab`）；
- **显示合成器**：面向 `Agent Host` 的
  `Session Shell`（`ui://ipab/session-host`）。

但当前 App SDK 的分层与这一内核模型尚不匹配：

1. **缺少通用 Layer 0 底座**：目前没有独立的通用
   `@ipab/app-sdk`，`globalThis.ipab`（`AppContext`）散落在 CLI 内部，各场景 SDK（`web-app-sdk`、`bundle-viewer-sdk`、`open-sdk`）各自维护平行的窄化类型定义。
2. **MCP Apps 与 Open 场景强耦合**：现有 MCP Apps SDK 位于
   `@ipab/open-sdk/mcp-apps`，绑定 `OpenSession` 且通过 `stdout`
   `OpenDescriptor` + 回环 HTTP `/mcp` 接入，不仅无法直接服务普通非 Open
   App，也在已有 Node IPC 之外多开了一条冗余的回环 TCP 信道。
3. **既有 SDK 定位与边界不清晰**：需要明确
   `@ipab/app-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/open-sdk` 以及既有
   `@ipab/web-app-sdk` / `@ipab/bundle-viewer-sdk` 之间的依赖方向与长期定位。

本 Idea 作为**总追踪入口**，确立统一的虚拟 OS 分层原则，并将具体设计、实现与验收拆分为 3 个依次推进的阶段子 Idea。

## 目标与预期结果

1. **确立清晰的虚拟 OS 内核 ↔ 用户态三层 App SDK Hierarchy**：
   - **Layer
     0（`@ipab/app-sdk`）**：最小通用内核 ABI（`libc`），对上层交互协议与业务领域保持中立；
   - **Layer 1（`@ipab/mcp-apps-sdk`）**：独立零双轨（无 Web App）MCP
     Apps 交互层，基于 Layer
     0 通用 IPC 子通道零 TCP 端口承载标准 MCP，并实现按 Session 虚拟化隔离；
   - **Layer 2（领域与既有 SDK 收敛）**：`@ipab/open-sdk` 成为构建在 Layer 0 +
     Layer 1 之上的文档编辑领域框架；明确 `@ipab/web-app-sdk` 与
     `@ipab/bundle-viewer-sdk` 的长期定位。
2. **收拢进程间通信拓扑**：在“人、Agent 与 IPAB App 通过 MCP / MCP
   Apps 协作”的 6 执行方主链路下，将 `IPAB Daemon` 与 `App Process`
   之间收拢为**单一通用 Node IPC 信道（零 TCP 端口）**。
3. **分阶段独立闭环交付**：每个阶段通过独立子 Idea 完成需求、调研、技术规格、测试与实现闭环，避免一次性大改失控。

## 关联阶段与子 Idea 索引

| Phase       | 层级与主题                                                                                            | 关联子 Idea ID     | 前置依赖                        | 当前状态                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Phase 1** | Layer 0：`@ipab/app-sdk` 最小内核 ABI 与通用 IPC 信道                                                 | `202612090906ae07` | 无                              | 已完成并由用户完成 `deployment` 验收（`af4d426` / `09d76ed`）                                        |
| **Phase 2** | Layer 1：`@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化                               | `202612090906962a` | 依赖 Phase 1（已满足）          | 已完成并由用户完成 `deployment` 验收（`a0f16b5` / `60ef8ee` / `0bd2adc`，`openChannel("ipab.mcp")`） |
| **Phase 3** | Layer 2：既有 App SDK（`@ipab/open-sdk` / `@ipab/web-app-sdk` / `@ipab/bundle-viewer-sdk`）收敛与迁移 | `2026120909067f73` | 依赖 Phase 1、Phase 2（已满足） | 已完成并由用户完成 `deployment` 验收（`7b1a5b4` / `a998b00` / `f6d090a` / `28645e6` / `0cdfb7a`）    |

## 范围与非目标

### 范围

- 统筹定义 6 核心执行方（`Agent Host`、`MCP Proxy`、`IPAB Daemon`、`App Process`、`Session Shell`、`App View`）、5 条信道（A–E）与三层 App
  SDK Hierarchy 的顶层架构原则。
- 追踪 Phase 1 → Phase 2 → Phase
  3 三个子 Idea 的依赖顺序、跨层契约一致性与最终端到端集成验收。

### 非目标

- 本总 Idea 不替代各子 Idea 自身的技术规格、测试规格与代码实现；各阶段由对应子 Idea 独立闭环。
- 不在本总 Idea 中引入公网 MCP 托管、新的多用户身份系统，也不将 Node
  `App Process` 宣称为操作系统级执行沙箱。
- 实际 npm 包命名可用性确认与发布须在对应阶段另获明确授权。

## 验收标准

1. **三阶段子 Idea 依次闭环**：Phase 1（`202612090906ae07`）、Phase
   2（`202612090906962a`）、Phase 3（`2026120909067f73`）全部完成
   `implementation` 与 `deployment` 验收并合入 `main`。
2. **依赖方向严格单向**：`@ipab/app-sdk` 零 MCP / Open /
   Web 依赖；`@ipab/mcp-apps-sdk` 仅依赖 `@ipab/app-sdk` 与标准 MCP，零 Open /
   Web 依赖；`@ipab/open-sdk` 在上层复用前两者。
3. **端到端场景全部验证通过**：纯普通 Node App（仅依赖
   `@ipab/app-sdk`）、独立零端口 MCP App（依赖 `@ipab/app-sdk` +
   `@ipab/mcp-apps-sdk`）与 Open 协作文档 App（`open-note`）在同一 `IPAB Daemon`
   下均可稳定运行，且通过仓库全量检查。
