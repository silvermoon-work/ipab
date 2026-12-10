# 部署记录（Ledger）：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

## 部署内容（部署了哪些东西）

- **交付分支与工作区**：`agents/phase2-mcp-apps-sdk`（独立 worktree
  `D:\Code\ipab.worktrees\phase2-mcp-apps-sdk`，尚未合入 `main`
  或推送远端，待用户确认后执行）；
- **核心交付物**：
  - `packages/mcp-apps-sdk`（`@ipab/mcp-apps-sdk@0.1.0-rc.0`，workspace 内已构建并通过
    `publint --strict`，**未发布至 npm**）；
  - `apps/cli`（`@ipab/cli`，已重建包含 `dist/child.js` 在内的完整产物，接入
    `ContextServer` `"ipab.mcp"` 子通道与 6 项 `SessionRegistry` /
    `Session Shell` 协议保真修正）。
- **回滚说明**：本阶段全部变更隔离在独立分支
  `agents/phase2-mcp-apps-sdk`，尚未修改 `main`
  与远端分支；若需回退直接丢弃或重置该分支即可。

## Agent 自测记录（验了哪些东西）

- **本地包构建与交付格式**：`@ipab/mcp-apps-sdk` 与 `@ipab/cli` 均通过
  `build`、`typecheck` 与 `publint --strict`；
- **零端口非 Open 示例 App 端到端实测（`TC-12`）**：在
  `apps/cli/test/daemon-mcp-apps-phase2.test.ts` 中通过真实子进程启动仅依赖
  `@ipab/app-sdk` + `@ipab/mcp-apps-sdk` 的独立非 Open
  App，验证零 TCP 监听端口、普通 `stdout` 不污染、经 `ContextServer`
  `"ipab.mcp"` 完成 `session_exec` / `session_call` / `session_view` /
  `session_ui_fetch` / `session_ui_call` / `session_ui_read_resource` /
  `session_close` 全流程通过；
- **全仓静态与单测验证**：全仓 27 个包
  `build`、`check-static`、`lint`、`test-ci` 全部通过（exit code 0）。

## 用户验收指引

1. 审阅分支 `agents/phase2-mcp-apps-sdk` 上的关键提交（`a0f16b5`、`60ef8ee`）及
   `packages/mcp-apps-sdk` 与 `apps/cli` 改动；
2. 可在独立 worktree `D:\Code\ipab.worktrees\phase2-mcp-apps-sdk` 运行：
   - `pnpm --filter @ipab/mcp-apps-sdk run test-coverage && pnpm --filter @ipab/mcp-apps-sdk run lint-package`
   - `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/daemon-mcp-apps-phase2.test.ts test/daemon-mcp-shell.test.ts`
3. 确认是否授权将分支合入 `main` 并推送 `origin/main`，以及是否接受 `deployment`
   阶段（记录 `authority: "user"`）。
