# 调研范围：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

> 所属总追踪 Idea：`202612090608be75`；前置依赖：Phase 1（`202612090906ae07`）。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | **基于 Layer 0 的 IPC MCP Transport 与视图侧标准 ABI**：`@ipab/mcp-apps-sdk` 如何基于 Phase 1 的 `openChannel("ipab.mcp")` 零端口封装标准 MCP `Transport`？视图侧如何严格遵循 MCP Apps `2026-01-26` `postMessage` JSON-RPC 2.0 而不注入私有全局对象？                       |
| [x]      | **单 Session 虚拟化 MCP 与并行隔离**：`IPAB Daemon` + `Session Shell` 如何为每个 `App View` 虚拟化出封闭的单会话 MCP（标准 `ui/*` 宿主协议 + 所属 `App Process` 后端声明的 MCP 工具/资源），严禁直连全局 IPAB MCP、Daemon 系统级 MCP 或跨 Session 访问？                   |
| [x]      | **标准协议与 `Session Shell` 适配缺口**：现有 `Session Shell` 与 `SessionRegistry` 的 6 项协议差异（能力字段位置、能力交集协商、首次输入/结果有序重放、`resources/read`、`_meta` 保真与普通执行退出归因）以及自包含离线 CSP 边界如何收口？                                |
| [x]      | **生命周期与故障语义**：`App Process`、`"ipab.mcp"` 子通道连接与 `Session Shell` / `App View` 三条独立生命周期在断连、卸载、自然退出与显式关闭时的边界如何定义？                                                                                                          |
