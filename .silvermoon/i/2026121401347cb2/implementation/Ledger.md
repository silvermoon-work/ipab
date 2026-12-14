# 实现记录（Ledger）：US-04 查看与理解全部 Sessions

> **Idea ID**：`2026121401347cb2`（`console-us04-session-overview`）
>
> **实现提交**：`5f23d49ccd7c1cc137dd040541ddac9fcd5a4ef8`（`feat(console,cli): implement unified US-04 Sessions viewing UX`）
>
> **验收反馈精修提交**：`9db958a7`（修复 `.badge-row`
> 纵向拉伸、收拢工具栏为单行并将样本提示移至底部轻状态栏）、`bf5eda6a`（移除
> `exec` 多余占位行、列表与详情改为脱敏 `ipab exec/open` 命令行）
>
> **上游已接受测试规格**：`c3c7b9d51be21121086733b670cda838a737372a`
>
> **验证环境**：Windows · Node `v26.14.0` · pnpm `12.29.0`

## 实现内容（做了哪些东西）

- **宿主层（`apps/cli`）**：
  - `apps/cli/src/system-console-sessions.ts`（新增）：实现纯本地有界 LRU（256 条，缺块 60s
    TTL）Bundle 元数据解析器 `LocalBundleMetaResolver`（优先查
    `builtins.apps`，其次本机 `IpfsStore` 浅解析
    `.bundle.yaml`，零网络请求，单批去重并发上限 8）、`redactLaunchArgs`
    脱敏管线（复用 `redactSensitiveText`
    并覆盖分立敏感 Flag 值、`--k=v`、`Bearer`、URL userinfo 与
    `knownSecrets`）、`formatLaunchArgsPreview` 与 `parseSourceTarget`。
  - `apps/cli/src/daemon-session-registry.ts`：在 `SessionReadOnlySnapshot`
    中透出 `swarm`、`confirmedCid`、`pendingDraft` 与 `targetBaseCid`。
  - `apps/cli/src/daemon-api.ts`：在 `listActiveRuns` 中透传 `argv` 与
    `openTarget` 快照，并向 `SystemConsoleHost` 注入 `builtinApps` 与本地只读
    `getLocalBlock` 端口。
  - `apps/cli/src/system-console.ts`：扩展
    `ActiveRunSnapshot`、`ConsoleRunEntry`、`RunsResponse` 与
    `SessionDetailResponse`；`query("runs")` 支持
    `scope: "all" | "active" | "attention" | "history"`（缺省保持 `"active"`
    向后兼容），实现按 `runId` 关联去重、终态历史覆盖
    `finalizing`、`counts`（`scope: "loaded-sample"`）、`historyLimited`、缺失时间排末尾及
    `launchArgs: []` 与 `null` 的严格区分。
- **服务端与共享契约（`bundles/system-console`）**：
  - `bundles/system-console/src/shared/model.ts`、`bundles/system-console/src/server/app.ts`：向后兼容扩展
    `RunScope`、`RunEntry`、`RunsResponse`、`SessionDetailResponse` 与
    `console_runs` 工具 schema。
- **前端模型与 Finder 分栏 UI（`bundles/system-console`）**：
  - `bundles/system-console/src/shared/sessions-model.ts`（新增）：纯函数实现双状态轴映射（`deriveRuntimeStatus`
    /
    `deriveSaveOutputStatus`）、诚实名称与上下文降级、本地列表匹配及时间/时长格式化。
  - `bundles/system-console/src/shared/SessionsView.tsx`（新增）：Finder 分栏工作列表，`本机全部空间`
    作用域标识、`全部 / 进行中 / 需关注 / 已结束` 样本视角、与顶栏 Swarm
    Spotlight 隔离的本地查找、单行省略脱敏启动参数、键盘导航、诚实加载/空态/无匹配/错误重试/过期/历史截断提示，以及
    `<= 760px` 窄屏单栏切换。
  - `bundles/system-console/src/shared/SessionInspector.tsx`（新增）：五段式详情面板、键盘可展开完整脱敏启动参数与技术详情
    `<details>`、成果分层与 `CopyContentLinkAction`
    复用、缺块提示、保留既有日志分页与受控关闭确认流（无假“继续工作／嵌入 App”等非目标按钮）。
  - `bundles/system-console/src/shared/ConsoleApp.tsx`、`bundles/system-console/src/web/style.css`：接入
    `SessionsView`，补充去重 `loadMore`、`closeStatus` 轮询及响应式样式。

## 测试用例变更记录

- 新增：`apps/cli/test/system-console.test.ts`（`TC-01`–`TC-04`）、`bundles/system-console/test/server.test.ts`
  与
  `mcp-view.test.tsx`（`TC-05`）、`bundles/system-console/test/console.test.tsx`（`TC-06`–`TC-12`）。
- 修改：`bundles/system-console/test/console.test.tsx` 既有运行列表断言适配新版
  `SessionsView` 与 `SessionInspector`，保留全部 US-01 / US-02
  / 日志 / 受控关闭回归断言。
- 删除：无。
- 提交 commit：`5f23d49ccd7c1cc137dd040541ddac9fcd5a4ef8`

## 验证记录（验了哪些东西）

- `vitest run --root apps/cli --config vitest.config.ts test/system-console.test.ts`：PASSED（41/41
  passed）。
- `pnpm --filter @ipab/system-console test-coverage`：PASSED（3 files / 44 tests
  passed；Statements `93.77%`、Branches `90.38%`、Functions `98.28%`、Lines
  `96.44%`，四项均 `>= 90%`）。
- 跨包构建（`@ipab/cli` -> `@ipab/system-console` ->
  `@ipab/cli`）：PASSED（最终验收 App CID
  `bafybeih7rfo4at5grfiyejtk4rfegdhk3lsjr4pnypqokp5tqq7d3in7de` 并刷新
  `apps/cli/dist/builtins/app.console.car`）。
- 根 `pnpm check`（`format-check`、`build` 19/19、`lint-package`
  20/20、`typecheck` 31/31、`lint` `--max-warnings=0`、`test-ci`
  38/38）：PASSED（exit code `0`）。
