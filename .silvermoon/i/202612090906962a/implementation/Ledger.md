# 实现记录（Ledger）：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

## 实现内容（做了哪些东西）

1. **新增独立 Layer 1 包
   `packages/mcp-apps-sdk`（`@ipab/mcp-apps-sdk`）**（commit
   `a0f16b5`、`60ef8ee`）
   - 严格零双轨：仅依赖 `@ipab/app-sdk`、`@modelcontextprotocol/sdk` 与
     `zod`，零 `@ipab/open-sdk`、`@ipab/web-app-sdk` 或 `@ipab/bundle` 依赖；
   - 服务端入口（`src/index.ts`、`src/transport.ts`、`src/assets.ts`、`src/server.ts`、`src/types.ts`）：基于 Phase
     1 `IpabChannel` 封装标准 MCP
     `Transport`（`createIpabChannelTransport`，自动清洗外发 JSON-RPC 载荷中的
     `undefined` 字段）、基于 `context.get(context.appCid, path)` +
     `readBoundedStream`
     的有界资产读取（`createAppAssetReader`）、零端口启动（`startMcpApp` 复用
     `openChannel("ipab.mcp")`）及 `defineMcpApp` / `createMcpAppServer` /
     `normalizeCsp` / `hasMcpAppsUiCapability`；
   - 纯浏览器视图入口（`src/view.ts`）：零 `node:*` 与零外部运行时依赖的 MCP
     Apps `2026-01-26` `postMessage`
     客户端（`connectMcpAppView`、`McpAppRpcError`），严格校验
     `event.source === window.parent`，支持
     `callTool`、`readResource`、`updateModelContext`、`scheduleModelContext`、`sendMessage`、`notifySizeChanged`、`startPolling`
     与 `ui/resource-teardown` 确认。
2. **`IPAB Daemon` `ContextServer` `"ipab.mcp"`
   子通道与 6 项协议保真修正**（commit `60ef8ee`）
   - `apps/cli/src/daemon-api.ts`：保持 HTTP `POST /v1/runs/:id/ipc` 路径
     `enableChannels: false`；在 `SessionRunHost` 新增 `attachContextServer`
     并在 `createSessionRunHost()` 中挂载 `ContextServer` 与清理钩子；
   - `apps/cli/src/daemon-session-registry.ts`：新增
     `createKernelChannelTransport` /
     `defaultCreateDownstreamClientFromChannel`；`startInProcessManagedApp` 接入
     `ContextServer` `"ipab.mcp"`，普通 `stdout`
     不再误杀进程，冲突双注册显式拒绝；统一使用
     `capabilities.extensions["io.modelcontextprotocol/ui"]`；合并
     `resources/list` 与工具 `_meta.ui.resourceUri` 发现视图并追踪
     `declaredResources`；新增单会话隔离的
     `readSessionResource`；`fetchViewHtml` 保真透传 `_meta`
     并强制执行离线自包含 CSP / `permissions` / `domain`
     校验（`VIEW_CSP_UNSUPPORTED`）；拆分 `supportsOpenSave` / `readOnly`
     / 正常退出归因（退出码 0 归因为 `finished`，拒绝非 Open 会话 `save: true`
     或 `publishTarget`）；
   - `apps/cli/src/daemon-mcp.ts`：新增 app-only 内部工具
     `session_ui_read_resource`，全链路保真 `session_ui_fetch` /
     `session_ui_call` / `session_ui_read_resource` 的 `_meta`；
   - `apps/cli/src/daemon-mcp-shell.ts`：在 `createSessionHostController` 与内联
     `renderSessionHostShellHtml()` 同步落地内层 `ui/initialize`
     版本校验（`-32602`）与真实 `hostCapabilities` 交集协商、不支持方法显式
     `-32601`、首次挂载 `tool-input` / `tool-result`
     有界缓存解包与有序重放、同视图复用、`resources/read` 与
     `ui/notifications/size-changed` 转发，以及修复 `code-review`
     发现的切换会话失败时旧 iframe 越权调用隐患（严格校验
     `!mounted || !currentSessionId` 与 `mountGeneration`）。

## 测试用例变更记录

- 新增：
  - `packages/mcp-apps-sdk/test/transport.test.ts`（`TC-01`）
  - `packages/mcp-apps-sdk/test/define-and-assets.test.ts`（`TC-02`）
  - `packages/mcp-apps-sdk/test/start.test.ts`（`TC-03`）
  - `packages/mcp-apps-sdk/test/view.test.ts`（`TC-04`）
  - `apps/cli/test/daemon-mcp-apps-phase2.test.ts`（`TC-05` ~ `TC-12`
    及旧 iframe 跨会话切换隔离回归）
- 修改：
  - `apps/cli/test/daemon-mcp-harness.ts`、`apps/cli/test/daemon-mcp-shell.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-session-lifecycle.test.ts`（适配
    `extensions` 能力字段、`session_ui_read_resource`、内层 `ui/initialize`
    协议版本与普通 `exec` 正常退出归因）
- 删除：无
- 提交 commit：`a0f16b5`、`60ef8ee`（分支 `agents/phase2-mcp-apps-sdk`）

## 验证记录（验了哪些东西）

- `pnpm --filter @ipab/mcp-apps-sdk run build && typecheck && test-coverage && lint-package`：全部通过（4 文件 18 用例，Stmts
  98.4% / Branches 92.37% / Funcs 98.59% / Lines 99.04%，`publint --strict`
  通过）；
- `pnpm exec run-s build check-static lint test-ci`（全仓 27 个工作区包）：全部通过（exit
  code 0）；
- 修复 `Session Shell`
  跨会话切换隔离缺陷后复跑：`pnpm --filter @ipab/mcp-apps-sdk run build`、`pnpm --filter @ipab/cli run build`、`pnpm --filter @ipab/cli run typecheck`、`vitest`（`daemon-mcp-shell.test.ts`、`daemon-mcp-apps-phase2.test.ts`、`daemon-mcp-tools.test.ts`、`daemon-session-lifecycle.test.ts`，4 文件 56 用例）、`eslint --max-warnings=0`、`prettier --check`：全部通过。
