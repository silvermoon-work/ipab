# 部署记录（Ledger）：IPAB App SDK Hierarchy 与最小内核 ABI（总追踪）

> 对应总追踪 Idea：`202612090608be75`。

## 部署内容（部署了哪些东西）

- **目标分支与基线**：`main`（已合入 Phase 1–3 全部交付提交，最新基线
  `5b7ef684`）。
- **三阶段交付汇总**：
  - **Phase 1（`202612090906ae07`）**：`@ipab/app-sdk` Layer 0 最小内核 ABI 与
    `ContextServer` 通用 IPC 子通道 —— 已于 `2026-12-10T05:22:45.271Z` 获得用户
    `deployment` `accept`。
  - **Phase 2（`202612090906962a`）**：`@ipab/mcp-apps-sdk` Layer
    1 零端口独立 MCP Apps 层与单 Session 虚拟化 —— 已于
    `2026-12-10T11:56:51.000Z` 获得用户 `deployment` `accept`。
  - **Phase 3（`2026120909067f73`）**：`@ipab/open-sdk`
    单轨化、`@ipab/web-app-sdk` 对齐、下线
    `@ipab/bundle-viewer-sdk`、Daemon 本地浏览器伪 Agent
    Host 与 5 个内置 Bundle 迁移 —— 已于 `2026-12-11T02:24:04.000Z` 获得用户
    `deployment` `accept`。
- **发布边界说明**：本总追踪覆盖仓库内源码、本地构建产物、测试、文档与交付清单收敛；npm 远程 Trusted
  Publishing 发布与外部三仓（`silvermoon`、`ipab-slides`、`ipab-incubator`）升级按既定非目标边界另行独立授权与推进。

## Agent 自测记录（验了哪些东西）

1. **三阶段子 Idea 闭环核对（TC-03）**：已在 `origin/main` 核实
   `202612090906ae07`、`202612090906962a`、`2026120909067f73` 均已包含
   `deployment` 阶段 `authority: "user"` 的 `accept`
   事件及完整自测/端到端验收记录。
2. **三层依赖单向性与零残留核对（TC-01）**：已核验 4 个 SDK 的 `package.json`
   依赖方向严格单向，且 `packages/bundle-viewer-sdk` 与
   `templates/bundle-viewer` 均已彻底移除。
3. **整仓 `pnpm check` 回归（TC-02）**：已在 Node `v26.14.0` /
   `pnpm@11.28.12`、基线 `5b7ef684` 上运行 `pnpm check` 全部通过（exit code
   `0`：`format-check`、`build` `18/18`、`lint-package` `20/20`、`typecheck`
   `30/30`、`lint-workspace` `1/1`、`test-ci` `36/36`）。

## 用户验收指引

Phase 1、Phase 2 与 Phase
3 的功能与端到端体验均已由您在对应子 Idea 中逐项亲手验证并接受。请复核本总追踪 Idea 的各阶段汇总记录（`requirements`、`research-scope`、`technical-spec`、`test-scope`
与 `deployment`），确认无误后可一并给予总追踪结项验收与提交同步授权。
