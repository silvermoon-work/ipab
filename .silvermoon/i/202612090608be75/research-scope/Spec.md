# 调研范围（总追踪）

> 本 Idea 为 App SDK
> Hierarchy 总追踪入口，具体技术调研分别在各阶段子 Idea 中展开：
>
> - **Phase 1（`202612090906ae07`）**：Layer 0 `@ipab/app-sdk`
>   最小内核 ABI 与通用 IPC 信道（首要推进）
> - **Phase 2（`202612090906962a`）**：Layer 1 `@ipab/mcp-apps-sdk`
>   独立零双轨 MCP Apps 层与单 Session 虚拟化
> - **Phase 3（`2026120909067f73`）**：Layer 2 既有 App SDK 收敛与迁移

## 跨阶段总览待对齐问题

| 用户关注 | 调研问题                                                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | **虚拟 OS 内核与三层 App SDK 边界**：`IPAB Daemon`（虚拟内核）与 `@ipab/app-sdk`（Layer 0）、`@ipab/mcp-apps-sdk`（Layer 1）、`@ipab/open-sdk` 等（Layer 2）之间的职责划分、依赖方向与演进约束如何保持长期稳定？ |
| [ ]      | **既有 SDK 定位与包交付收敛**：`@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk` 在新 hierarchy 中的长期角色是什么，新增 `@ipab/app-sdk` 与 `@ipab/mcp-apps-sdk` 对核心包交付清单与版本联动有何影响？             |
