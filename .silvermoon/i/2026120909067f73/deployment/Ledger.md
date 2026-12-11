# 部署记录（Ledger）：Phase 3 — 既有 App SDK 收敛、Open 单轨化与本地浏览器 MCP App Host

## 部署内容（部署了哪些东西）

- **目标分支与提交**：`main`
  分支（实现与修复 commit：`7b1a5b4`、`a998b00`、`f6d090a`、`28645e6`、`0cdfb7a`）。
- **交付范围**：
  - 仓库内完整三层 App SDK Hierarchy（Layer 0 `@ipab/app-sdk`、Layer 1
    `@ipab/mcp-apps-sdk`、Layer 2 纯单轨 `@ipab/open-sdk`）与独立本地 Web App
    SDK `@ipab/web-app-sdk`；
  - `IPAB Daemon` 本地浏览器伪 Agent
    Host（`/ui/sessions/:sessionId`、`/ui/sessions/:sessionId/rpc`）与 CLI
    `ipab open` 零端口纯 MCP App 浏览器承载能力；
  - 已下线 `@ipab/bundle-viewer-sdk` 与
    `templates/bundle-viewer`，交付包集合收敛为 8 个包；
  - 5 个内置 Bundle（`open-note`、`swarm-explorer`、`system-console`、`testcase-viewer`、`template-viewer`）均已完成单轨 MCP
    App 迁移并重新构建 CAR 产物。
- **发布边界说明**：本次交付仅完成源码、本地构建产物、测试与发布配置收敛，未在未获单独授权前执行 npm 远程发布。

## Agent 自测记录（验了哪些东西）

1. **全仓质量门禁（TC-13）**：运行 `pnpm check`（`format-check`、`build`
   26/26、`typecheck` 37/37、`lint-package` 16/16、`lint`、`test-ci`
   52/52）全部通过。
2. **8 个公开交付包打包与导出校验**：对
   `@ipab/app-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/open-sdk`、`@ipab/web-app-sdk`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/ipfs-store`、`@ipab/cli`
   运行 `publint --strict` 全部通过。
3. **Daemon 本地浏览器伪 Agent Host 与真实内置 Bundle
   E2E（TC-05..TC-07、TC-10、TC-12）**：
   - `apps/cli/test/daemon-browser-host.test.ts` 实测通过（含独立
     `uiToken`、`HttpOnly; SameSite=Strict` Cookie、nonce
     CSP、`<iframe sandbox="allow-scripts">`、`tools/call` / `resources/read`
     转发、关页保活与 MCP Host 共享会话）；
   - `bundles/swarm-explorer`（63/63，含 2 个真实 Daemon `/v1/sessions/exec` +
     Browser Host `release-e2e`）与 `bundles/system-console`（12/12，含
     `release-e2e`）实测通过；
   - 真实本地 Demo 端到端验收通过：在独立临时目录 `D:\Temp\ipab-phase3-demos`
     构建并发布 `demo-open-memo` /
     `demo-memo-doc`、`demo-mcp-counter`、`demo-web-clock`
     至本机 `local` Swarm，实测 `ipab open`、`ipab exec` 浏览器交互与 IPAB MCP
     嵌入式 UI（零端口 `ipab.mcp`、独立 `/view` CSP 隔离、无 Windows
     控制台弹窗）均通过用户实测验收。

## 用户验收指引

请您在本地按需执行以下任一操作，确认实际体验符合预期后给予 `deployment` 阶段
`accept`：

1. **CLI 本地浏览器伪 Agent Host 打开纯 MCP App**：
   - 构建后通过 CLI 运行 `ipab open` 打开 `bundles/open-note` 产物（或运行
     `ipab explore` /
     `ipab console`），确认系统浏览器自动打开 Daemon 本地伪 Agent
     Host 页面并渲染标准 MCP App View；
   - 在浏览器中执行编辑、Checkpoint / Finish /
     Cancel，并验证关闭浏览器标签页后重新打开同一 URL 可恢复会话。
2. **MCP Host 同源协作**：
   - 在 Agent Host（如 VS Code Copilot）通过 IPAB MCP 打开同一类 Open
     Bundle，确认与 CLI 浏览器伪 Agent Host 渲染同一套 UI 且零回环 `/mcp` 端口。
3. **模板与交付清单确认**：
   - 运行 `ipab init --help` 或检查模板列表确认已收敛为 `node` /
     `web-app`，不再包含 `bundle-viewer`。
