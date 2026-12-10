# 部署记录（Ledger）：Layer 0 最小内核 ABI 与通用 IPC 子通道（Phase 1）

> 对应 Idea：`202612090906ae07`。本阶段保持默认 `consensus`
> 策略，已提交供用户最终验收；**不自动记录 `deployment` 的 `accept`
> 事件**，待用户亲手验收并明确接受后再由用户侧确认。

## 部署内容（部署了哪些东西）

- **交付基线 commit**：`af4d426`（`af4d426ae7c7ef50591f42fa2ec01851c96b8318`，核心实现与自动化测试）、`32fbb4b`（`implementation/Ledger.md`）。
- **已交付的工作区构建产物（集成至 `main`）**：
  - `packages/app-sdk`（`@ipab/app-sdk`）：已完成构建至
    `packages/app-sdk/dist/`，并通过
    `publint --strict`（`All good!`）与覆盖率门禁校验。
  - `apps/cli`（`@ipab/cli`）：已完成构建至 `apps/cli/dist/`（含更新后的
    `dist/child.js`、`ContextServer` 通用 JSON-RPC 2.0 子通道路由器与 Layer 0
    ABI 运行时），并通过仓库根 `pnpm check` 全量校验。
- **npm 发布边界声明**：
  - 依据项目交付规范，本阶段**不自动执行 npm 公共仓库发布**（npm 正式/预发布需要单独的显式版本与提交授权及 Trusted
    Publishing 流程）。
  - 本次交付范围为已验证的 monorepo 工作区包与集成至 `main` 分支的运行时产物。
- **回滚说明**：如需回退至 Phase 1 集成前的状态，回滚 `af4d426`
  及后续台账提交并重新执行 `pnpm install --frozen-lockfile && pnpm check`
  即可恢复。

## Agent 自测记录（验了哪些东西）

1. **端到端通用子通道自测（`TC-17`）**：
   - 用例文件：`apps/cli/test/app-sdk-channel-e2e.test.ts`
   - 覆盖链路：基于真实构建产物 `apps/cli/dist/child.js` 与 `ContextServer`
     运行最小非 MCP loopback App，在 `ipab.test.echo` 通道上验证双向 JSON-RPC
     2.0 通信、`get`、`put`、keepalive 保活、自然退出，以及默认宿主（`enableChannels: false`）返回
     `CHANNEL_UNSUPPORTED` 边界。
   - 结果：`apps/cli/test/app-sdk-abi.test.ts` 与
     `apps/cli/test/app-sdk-channel-e2e.test.ts` 共 15/15 用例全部通过。
2. **全量构建、包规范与质量门禁自测（`TC-18`）**：
   - 仓库根
     `pnpm check`（`format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）：52/52 任务全部通过（exit
     code `0`）。
   - `pnpm --filter @ipab/app-sdk lint-package`（`publint --strict`）：`All good!`。
   - `pnpm --filter @ipab/app-sdk test-coverage`：22/22 用例通过（Statements
     `100%` / Branches `99.4%` / Functions `100%` / Lines `100%`）。

## 用户验收指引

- 当前状态：**已提交等待用户验收（`consensus`）**。
- 建议验收方式：
  1. 在工作区确认 `packages/app-sdk` 导出契约与 `apps/cli` Layer 0 ABI
     / 通用 IPC 子通道集成结果符合预期；
  2. 可按需复跑
     `pnpm --filter @ipab/app-sdk test-coverage`、`pnpm --filter @ipab/app-sdk lint-package`、`pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/app-sdk-channel-e2e.test.ts`
     或根目录 `pnpm check` 复核结果；
  3. 确认无误后，明确回复接受 `deployment`，再记录 `authority: "user"` 的
     `accept` 事件。
