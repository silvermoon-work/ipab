# 调研范围：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | Swarm Explorer 焦点上下文的文本格式与结构化载荷应如何设计，以在保持与 Open Note `[IPAB Focus Context]` 一致风格的同时，准确表达应用标识、固定根快照 CID、只读标记、当前目录路径，以及选中条目的名称、相对路径、类型（Folder / File / Bundle / Artifact 等）和目标 CID（覆盖 v7 UnixFS 与 v5–v6 扁平 Names 两种视图）？ |
| [x]      | `Explorer` 与 `FileBrowser` 共享组件应如何暴露当前目录与选中条目的只读焦点状态，确保在切换目录、切换选中项、取消选中或通过 Hub / State 视图切换根快照后焦点即时更新且不残留过时路径或 CID？                                                                                                                            |
| [x]      | `McpExplorer` 应如何通过 `@ipab/open-sdk/mcp-apps/view` 的 `updateModelContext` / `scheduleModelContext` 实现去重、节流/防抖、卸载或 `ui/resource-teardown` 时的上下文清理，并确认 Daemon 外壳 `ui://ipab/session-host` 的 `ui/update-model-context` 透传契约无缺口？                                                  |
| [x]      | 如何保证焦点同步全过程仅消费前端当前可见/已加载的只读状态、零网络访问、不触发 Hub HEAD 检查或本地 Pin，且完全不影响普通浏览器 Web UI 的既有行为？                                                                                                                                                                      |
| [ ]      | v7 文件浏览器与 v5–v6 名称列表在点击已选中条目或切换目录时，如何支持显式取消选中并同步清空选中项焦点？                                                                                                                                                                                                                 |
| [ ]      | 当用户对选中条目显式执行“Inspect selected target”并在本地加载了 Bundle / Artifact 元数据后，焦点上下文应如何按需补充已加载的只读类型/载荷 CID 信息而不触发任何额外请求？                                                                                                                                               |
| [ ]      | `@ipab/swarm-explorer` 构建产物与 `@ipab/cli` 内置 `app.swarm-explorer.car` 的构建链路及测试覆盖方案应如何组织，以确保构建一致且通过根 `pnpm check`？                                                                                                                                                                  |
