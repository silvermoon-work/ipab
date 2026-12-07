# 实现记录（Ledger）：IPAB Daemon 常驻 MCP Server

> 对应 Idea：`202612071003a689`（`daemon-mcp-server`）。
>
> **当前状态：进行中（WIP，尚未 `submit` /
> `accept`）**——核心源码已落地并通过构建、ESLint 与独立 Code
> Review 缺陷修复；自动化测试阶段因 `apps/cli/test/`
> 受组织内容排除策略限制暂被阻塞，待解除限制后补齐自动化测试与全量 `pnpm check`
> 验证。

## 实现内容（做了哪些东西）

### 新增核心模块（`apps/cli/src/`）

- `apps/cli/src/daemon-session-registry.ts`：实现统一 `SessionRegistry`，支持
  `mode: "open" | "exec"` 与 `origin: "daemon" | "cli"`
  双来源会话托管、状态机（`starting` / `active` / `detached` / `closing` /
  `finished` / `crashed`，无静默回收）、`MAX_MANAGED_SESSIONS`
  并发槽位预留与限制、`<stateDir>/swarm-daemon/sessions.json`
  持久化与重启 PID 巡检、视口断连转 `detached`、`session_inspect` /
  `session_call`（含 `"model"` / `"app"` 可见性校验、前置 JSON
  Schema 校验与错误提示）/ `session_view` / `session_close`（可编辑 `open`
  强制显式 `save: boolean`）与 `fetchViewHtml`。
- `apps/cli/src/daemon-mcp-shell.ts`：实现静态 `ui://ipab/session-host`
  统一会话外壳（零网络 CSP、内存闭包隔离 `sessionId`、重复 `session_view`
  防误重载、通过隐藏工具 `session_ui_fetch` 与 `session_ui_call` 透明桥接内层
  `<iframe srcdoc>`）及纯可测控制器 `createSessionHostController`。
- `apps/cli/src/daemon-mcp.ts`：实现挂载在 Daemon `/mcp` 的有状态 Streamable
  HTTP MCP
  Server，暴露 7 域静态稳定工具集（`swarm_*`、`fs_*`、`session_*`、`profile_*`、`app_*`、`template_*`、`skill_*`，外加仅 iframe 可见的
  `session_ui_fetch` 与 `session_ui_call`，不发送 `tools/list_changed`）、静态
  `ui://ipab/session-host` 资源、双形态返回与统一错误码、以及 `DELETE /mcp`
  视口清理。

### 修改与集成（`apps/cli/src/`）

- `apps/cli/src/daemon.ts`：在 `ServeDaemonOptions` 新增 `mcpHandler`，挂载受
  `127.0.0.1`、`allowedLoopbackHost`、`allowedLoopbackOrigin` 与
  `timingSafeEqual` `Bearer` 鉴权保护的 `/mcp` 端点。
- `apps/cli/src/daemon-api.ts`：在 `DaemonService` 集成
  `SessionRegistry`、`hasActiveWork()`、`createMcpBackend()`，并新增
  `/v1/sessions`
  系列内部回环路由（列表、详情、`register`、`heartbeat`、`unregister`、`close`）供 CLI 与 M3-b
  Console 消费。
- `apps/cli/src/daemon-client.ts`：新增 `client.sessions`
  客户端方法（`list`、`inspect`、`register`、`heartbeat`、`unregister`、`close`）。
- `apps/cli/src/mcp-bridge.ts`：重构为极薄 stdio 代理（`McpStdioProxy` /
  `runMcpStdioProxy`），负责 `ensureDaemon` 冷启动、读取受保护
  `endpoint.json`、`Mcp-Session-Id`
  转发、SSE 响应处理、Daemon 重启后单飞重连与幂等重试（非幂等写返回
  `DAEMON_RESTARTED_RETRYABLE`）及 `stdin` 关闭时发送 `DELETE /mcp`。
- `apps/cli/src/cli-daemon.ts`、`apps/cli/src/cli.ts`、`apps/cli/src/swarm.ts`：将
  `ipab mcp` 接入新薄代理，在 Daemon 启动与关闭路径挂载/回收 `DaemonMcpServer`
  并接入 `hasActiveWork` 守卫，在终端 `ipab open` / `ipab exec`
  启动时向 Daemon 注册 CLI Session、心跳轮询受控关闭指令并在退出时注销。

### 独立 Code Review 捕获并已修复的缺陷（9 项）

1. 新增 `session_ui_call`（`visibility: ["app"]`）透传原始
   `CallToolResult`，解决内层 MCP App 视图调用 `session_state`
   等 app-only 工具被拒及响应结构被包装的问题；
2. 修复 `fs_search` 传参键名（`q`）、`fs_history`
   读取字段（`items`）、`template_set(remove)` 补齐 `expect`
   CID、`skill_set(remove)` 全局技能传参（`globalName`）与 `skill_sync`
   结构化结果返回；
3. 修复并发 `openSession`/`execSession` 容量槽位泄漏、并发
   `ensureDownstreamConnected` 客户端泄漏与关闭竞态、`McpStdioProxy`
   错峰并发失败导致重复重连与视口泄漏。

## 测试用例变更记录

- 新增：待补充（计划覆盖
  `TC-01`–`TC-48`：`apps/cli/test/daemon-mcp.test.ts`、`apps/cli/test/daemon-mcp-shell.test.ts`）
- 修改：待更新（`apps/cli/test/mcp-bridge.test.ts` 当前仍为旧 M2
  bridge 测试）

## 验证记录（验了哪些东西）

### 已通过的源码级验证

- `pnpm --filter @ipab/cli build`：通过（exit 0）
- `pnpm exec eslint`（覆盖全部 10 个新增/修改的 `apps/cli/src/*.ts`
  文件）：通过（0 errors, 0 warnings）
- `pnpm exec prettier --write`（上述 10 个源码文件及本 Ledger）：通过
- `apps/cli/src/*` TypeScript 类型检查：源码本身 0 错误（仅受限未更新的旧测试
  `apps/cli/test/mcp-bridge.test.ts` 存在旧导出引用报错）

### 待补齐的最终验收验证（完成后方可 `submit` / `accept` 本阶段）

- 补齐 `TC-01`–`TC-48` 自动化测试并更新 `apps/cli/test/mcp-bridge.test.ts`
- 运行 `pnpm --filter @ipab/cli typecheck`、`pnpm --filter @ipab/cli test`
  与仓库根 `pnpm check` 全量通过
