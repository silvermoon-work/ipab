# 待抽离非核心资产暂存区（`extract/`）

本目录用于集中归置 `silvermoon-work/ipab`
在 0.3.0 发布前整理出的**非 npm 待抽离资产**，使其与本仓 **L1 Host
Daemon（`@ipab/host`）及其访问层（`@ipab/host-client`、`@ipab/cli`）**
的核心目录清晰隔离，便于在 0.3.0 发布后按生态仓库边界逐步抽离。

## 边界约定

- **非 pnpm workspace 成员**：[`pnpm-workspace.yaml`](../pnpm-workspace.yaml)
  仅包含 `apps/*` 与
  `packages/*`，本目录下任何子项目均不参与 workspace 依赖图或主仓构建编排。
- **不随主仓 npm 发布**：本目录不包含
  `deliverable.yaml`，不会被打包或发布至 npm。
- **协议分工原则**：遵循“协议跟随能力提供方”原则——子进程传输 ABI 归
  `ipab-kernel`，上层宿主与 App 协议归本仓 Host，`silvermoon-work/ipab-sdk`
  仅承接开发者脚手架模板与契约消费端 SDK，不拥有协议定义。

## 资产清单与目标仓库

| 当前路径                             | 原用途                    | 目标抽离仓库                   | 说明                                                       |
| ------------------------------------ | ------------------------- | ------------------------------ | ---------------------------------------------------------- |
| `extract/templates/node`             | Node App 脚手架模板       | `silvermoon-work/ipab-sdk`     | 当前仍由 `@ipab/bundle` 预览回归测试读取                   |
| `extract/templates/web-app`          | Web App 脚手架模板        | `silvermoon-work/ipab-sdk`     | 独立本地 Web App 模板                                      |
| `extract/templates/mcp-app`          | MCP App 脚手架模板        | `silvermoon-work/ipab-sdk`     | 零端口单轨 MCP App 模板                                    |
| `extract/templates/open-app`         | Open App 脚手架模板       | `silvermoon-work/ipab-sdk`     | 当前仍由 `@ipab/bundle` 预览回归测试读取                   |
| `extract/examples/agent-skill`       | Agent Skill Bundle 示例   | `silvermoon-work/ipab-bundle`  | 当前仍由 `@ipab/bundle-builder` 测试与 Turbo `inputs` 引用 |
| `extract/examples/note-type`         | Note Type Schema 示例     | `silvermoon-work/ipab-bundle`  | 纯类型定义示例                                             |
| `extract/experiments/mcp-apps-probe` | MCP Apps 协议探针实验工具 | `silvermoon-work/ipab-testlab` | 零依赖多宿主 CSP 能力探针与基准套件                        |
