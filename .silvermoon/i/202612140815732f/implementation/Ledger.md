# 实现记录（Ledger）：US-07 安全结束工作

> **Idea ID**：`202612140815732f`（`console-us07-safe-close-and-cleanup`）
>
> **实现提交**：`50ea646005cad806b33df5b81ee30ba1fc235e01`（`feat(console,cli): implement US-07 safe close, kill, remove and output-guard cleanup`）
>
> **上游已接受测试规格 tree**：`f892c16a5c382c6c338400faaff36b540c24e530`

## 实现内容（做了哪些东西）

共 16 个变更文件：

- **宿主层（`apps/cli`）**：
  - `apps/cli/src/daemon-session-registry.ts`：修正干净态/只读 Open 会话
    `closeSessionVerified({ action: "close" })`
    仅提交已确认输出（`confirmedCid ?? sdkMetadata?.confirmedCid ?? bundleCid ?? null`），`discard`
    显式清理 `pendingDraft`，`save`
    失败（含 CAS 冲突/通道错误）恢复状态并保留草稿不假报成功、超时返回
    `uncertain`，透传 `dirty`。
  - `apps/cli/src/system-console.ts`：扩展 `ConsoleCloseAction` 为 7 项（`save`
    / `discard` / `close` / `cleanup` / `kill` / `remove` /
    `remove-with-output`），新增 `OutputCleanupStatus` / `OutputGuardAssessment`
    / `OutputCleanupResult` / `ControlVersionInput`；统一目标解析
    `resolveControlTarget` 同时支持活跃 Session 与纯历史 `RunRecord`；全维度
    `computeControlVersion` 含 `localOutputActualCid`；按 `selfRunId` 与
    `selfSessionId` 双层防自关硬拦截（移除旧异步自关路径）；实现
    `kill`、`remove`
    与两阶段防误删守卫（路径/CID 一致性 + 跨活跃会话与未删除历史引用检查）的
    `remove-with-output`。
  - `apps/cli/src/daemon-api.ts`：向 `SystemConsoleHost` 注入
    `killSession`、`hasActiveRetentionHold`、`inspectLocalOutputPath` 与
    `removeSessionAndHistory`（`LOCAL_SWARM_URL`
    互斥锁内二次复核守卫，先卸载输出再移除记录）。
- **服务端与共享契约（`bundles/system-console`）**：
  - `bundles/system-console/src/shared/model.ts`、`bundles/system-console/src/server/app.ts`：对齐 7 项
    `ConsoleCloseAction`
    与可选扩展字段，严格保持 16 个内置 MCP 工具零增删改名并兼容纯历史 `runId`。
- **前端模型与 Finder 分栏 UI（`bundles/system-console`）**：
  - `bundles/system-console/src/shared/CloseConfirmDialog.tsx`（新增）、`bundles/system-console/src/shared/SessionInspector.tsx`、`bundles/system-console/src/shared/SessionsView.tsx`、`bundles/system-console/src/shared/ConsoleApp.tsx`、`bundles/system-console/src/shared/sessions-model.ts`、`bundles/system-console/src/web/style.css`：实现 Finder 分栏两阶段预览确认弹层、脏态三选一、四类动作分组、防误删守卫阻断与一键切换「仅移除记录」、漂移/过期重预览、三维度诚实结果面板（含
    `uncertain` 与「刷新核验状态」）、双入口一致、`Escape`
    隔离、焦点恢复与窄屏零横向溢出。

## 测试用例变更记录

- 新增：`apps/cli/test/daemon-session-registry.test.ts`、`apps/cli/test/system-console.test.ts`
  中 `TC-01`–`TC-07` 用例、`bundles/system-console/test/server.test.ts` 与
  `bundles/system-console/test/mcp-view.test.tsx` 中 `TC-08`/`TC-12`
  用例、`bundles/system-console/test/console.test.tsx` 中 `TC-09`–`TC-12` 用例。
- 修改：`apps/cli/test/system-console.test.ts`
  中 3 处依赖旧异步自关路径的既有断言按双层防自关硬拦截规范更新。
- 删除：无。
- 提交 commit：`50ea646005cad806b33df5b81ee30ba1fc235e01`

## 验证记录（验了哪些东西）

- `vitest run --root apps/cli --config ../../vitest.config.ts test/system-console.test.ts test/daemon-session-registry.test.ts`：PASSED（2
  test files / 51 tests passed）。
- `pnpm --filter @ipab/system-console test-coverage`：PASSED（3 test files / 51
  tests passed；Statements `94.2%`、Branches `91.03%`、Functions `98.44%`、Lines
  `96.83%`，四项均 `>= 90%`）。
- 跨包构建（`@ipab/cli` -> `@ipab/system-console` -> `@ipab/cli`）：PASSED，内置
  `@ipab/system-console` App CID 为
  `bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq`，刷新
  `apps/cli/dist/builtins/app.console.car`。
- 根 `pnpm check`（`format-check`、`build` 19/19、`lint-package`
  20/20、`typecheck` 31/31、`lint` `--max-warnings=0`、`test-ci`
  38/38）：PASSED（exit code `0`）。
