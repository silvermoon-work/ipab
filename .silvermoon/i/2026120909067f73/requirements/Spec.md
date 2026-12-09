# 需求规格：Phase 3 — 既有 App SDK（`@ipab/open-sdk` 等）收敛与迁移

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 前置依赖：Phase 1（`202612090906ae07`）、Phase 2（`202612090906962a`）。
>
> 状态：需求草案，待 Phase 1 与 Phase 2 推进后细化。

## 问题背景

在 Phase 1（`@ipab/app-sdk`）与 Phase
2（`@ipab/mcp-apps-sdk`）建立起新的底层与交互层后，仓库内既有的三个 App
SDK 需要完成对齐与收口：

- `@ipab/open-sdk` 目前仍内置自己的 MCP Apps 服务端/视图实现与独立回环 HTTP
  `/mcp` 监听；
- `@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk` 在新的零双轨 App SDK
  Hierarchy 中的长期定位（独立保留、基于 `@ipab/app-sdk`
  对齐、还是仅维护兼容）需要明确拍板。

## 目标与预期结果

1. **`@ipab/open-sdk` 切换为上层领域框架**：基于 `@ipab/app-sdk` 与
   `@ipab/mcp-apps-sdk`
   重构，专注文档模型、事务、原格式保存、Checkpoint、Finish 与 Cancel，移除重复的 MCP
   Apps 与视图 RPC 实现。
2. **既有 Open App 平滑兼容**：保留
   `@ipab/open-sdk/mcp-apps`、`@ipab/open-sdk/mcp-apps/view` 与 `runMcpApp`
   的兼容导出（老应用的 Web UI 与旧 `OpenDescriptor` 兼容隔离在 `@ipab/open-sdk`
   与 Daemon 兼容路径中），并迁移 `open-note` 示例验证复用。
3. **明确 `@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk` 的定位**：统一其对
   `@ipab/app-sdk` 的依赖关系或明确维护边界，更新仓库文档与交付清单。

## 范围与非目标

### 范围

- 重构 `@ipab/open-sdk` 委托至 `@ipab/app-sdk` 与 `@ipab/mcp-apps-sdk`，迁移
  `bundles/open-note`。
- 评估并明确 `@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk`
  在新 hierarchy 中的定位与对齐动作。
- 更新仓库根文档、SDK README、workspace 构建图与交付清单配置。

### 非目标

- 不破坏现有已发布 Open
  App 的核心内容编辑、Checkpoint、Finish、Cancel 与原格式保存语义。
- 不在未获授权前执行 npm 正式发布。

## 验收标准

1. **`@ipab/open-sdk` 零重复实现**：不再维护独立的 MCP
   Apps 服务端与浏览器 JSON-RPC 桥接，全部复用 `@ipab/mcp-apps-sdk`。
2. **Open 回归全部通过**：`open-note` 及 `@ipab/open-sdk`
   全部测试（含 Checkpoint、Finish、Cancel、保存重试与响应排空）通过，行为无回归。
3. **全仓 SDK 分层文档与交付清单一致**：`pnpm check`
   全绿，且新旧 SDK 边界与迁移指南清晰完备。
