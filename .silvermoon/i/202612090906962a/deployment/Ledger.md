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

## 真实宿主交互验收记录（2026-12-10）

- **验收环境与基线**：`main` @ `0bd2adc`，本机 `pnpm link-cli`
  与 Daemon 已运行，在真实 VS Code MCP Apps 宿主中通过内嵌 MCP
  Apps 视图（`openBrowser: false`）完成端到端交互验证。
- **Demo 素材**：`ipab://local/demo/phase2-zero-port-demo`（CID：`bafybeiejl3mv6kndzag7gwapsxyv3hq63txxntqt4pe2bls26q4tvtze2y`，零
  `@ipab/open-sdk`、零 Web App、零 TCP 端口）。
- **验证项与实测结果**：
  1. **零端口启动与可见性过滤（`s17`）**：`session_exec` 返回
     `mode: "exec"`、`status: "active"`、`webUrl: null`、`viewUri: "ui://phase2-demo/counter"`；模型侧仅暴露
     `increment` 与
     `model_only_summary`，`app_only_ping`（`visibility: ["app"]`）正确过滤；启动期
     `stdout` 普通文本与非 `OpenDescriptor` JSON 未干扰 `ipab.mcp` IPC 握手。
  2. **MCP Apps 视图交互（用户实测确认）**：
     - `ui/initialize` 握手显示
       `Connected (MCP Apps 2026-01-26 over ipab.mcp IPC)`、`ABI v1`、`context.get(appCid, ...)`
       banner 及完整 `hostCapabilities` / `hostContext`（含 VS
       Code 主题 CSS 变量透传）；
     - `+1 (increment)` / `+5 (increment)` 共享工具调用与 `_meta.traceId`
       保真正常；
     - `App-Only Ping`（`session_ui_call`）、`Read Resource`（`session_ui_read_resource`
       读取
       `app://phase2-demo/info.json`）、`Sync Focus Context`（`ui/update-model-context`）均正常。
  3. **模型侧调用与视图复用**：在用户视图累加至 `6`
     的基础上，`session_call(s17, "increment", { by: 3 })` 推进至
     `counter=9`，`model_only_summary`
     返回一致结果；`session_view(s17, "ui://phase2-demo/counter")`
     成功复用状态并收到 `tool-input` / `tool-result` 投递。
  4. **双会话并行隔离（`s17` vs `s18`）**：并行拉起
     `s18`（`webUrl: null`），`session_call(s18, "increment", { by: 100 })` 返回
     `counter=100`（独立从 `0` 起步），同期
     `session_call(s17, "model_only_summary")` 仍保持
     `counter=11`，双会话状态完全隔离。
  5. **不可保存校验与干净退出**：`session_close(s17, save: true)`
     被明确拒绝（`VALIDATION_ERROR`，`mode: "exec"`、`supportsOpenSave: false`）；正常
     `session_close(s17)` 与 `session_close(s18)` 均以
     `status: "finished"`、`saved: false` 干净退出。
- **用户验收结论**：用户已亲手验证并明确表态接受本阶段交付（`authority: "user"`）。
