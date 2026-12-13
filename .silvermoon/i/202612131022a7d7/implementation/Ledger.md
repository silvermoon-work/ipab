# 实现记录（Ledger）：US-02 方便地切换 Swarm

> **Idea ID**：`202612131022a7d7`
>
> **实现提交**：`ec03f83eab6d86508d3f6935665567d3010cbb12`

## 实现内容（做了哪些东西）

- **宿主只读目录、默认值四态解析与定向探测**（`apps/cli`）：
  - `apps/cli/src/hub-store.ts`：新增
    `readRawDefaultHubSwarmAlias(stateDir)`，区分未设置与悬空
    `defaultAlias`，读取/解析错误直接传播。
  - `apps/cli/src/system-console.ts`：扩展
    `SystemConsolePorts`（`getDefaultSwarmConfig`、`readRawDefaultHubAlias`）；新增只读
    `query({ kind: "swarms" })`（合并 `local` / Hub / Legacy、生成 `displayName`
    与消歧 `disambiguator`、7 态 `SwarmAvailability`、4 态
    `DefaultSwarmResolution` 含悬空与 `AMBIGUOUS_DEFAULT`、失败传播
    `CONSOLE_UNAVAILABLE` 不以仅含 `local` 掩盖）；扩展 `refresh()` 支持精确
    `identityKeys?: string[]`（上限 64，`local`/`legacy` 零网络请求）。
  - `apps/cli/src/daemon-api.ts`：向 `SystemConsoleHost` 注入
    `getDefaultSwarmConfig` 与 `readRawDefaultHubAlias`。
- **双入口协议与无竞态 Swarm 选择上下文**（`bundles/system-console`）：
  - `bundles/system-console/src/shared/model.ts`：新增
    `SwarmAvailability`、`SwarmCatalogEntry`、`DefaultSwarmResolution`、`SwarmsResponse`，扩展
    `ConsoleClientPort`。
  - `bundles/system-console/src/shared/swarm-context.tsx`：新增可复用的
    `SwarmSelectionProvider` 与
    `useSelectedSwarm()`（供后续 US-01 直接订阅），实现基于单调轮次守卫
    `selectionGenRef` 的无竞态切换（不依赖
    `AbortSignal`）、单次初始化默认值解析、视口内纯内存隔离与按 `identityKey`
    精确对账（仅改别名 / 目标消失 / 身份变化）。
  - `bundles/system-console/src/server/app.ts` 与
    `bundles/system-console/src/web/mcp-view.tsx`：注册只读 `console_swarms`
    工具（严格空对象校验）、扩展 `console_refresh` 支持 `identityKeys`、更新
    `createMcpConsoleClient`，并修正 `assetEntry: "console.html"`
    以确保内置浏览器宿主 iframe 正常加载。
- **跨页面 UI 与作用域区分**（`bundles/system-console`）：
  - `bundles/system-console/src/shared/ConsoleApp.tsx` 与
    `bundles/system-console/src/web/style.css`：在全部 5 个 Tab 顶部增加原生
    `<label>` + `<select>` 持久 Swarm 切换栏、状态徽章与定向探测/重试按钮；新增
    `unset` / `invalid-default` / `catalog-error` / `removed` /
    `identity-changed` 横幅提示；在 `Overview`
    顶部新增「当前 Swarm 空间」面板（`当前 Swarm 作用域`）；为全部全局区域标注
    `本机全局范围` 徽章并在全域 `Connections` 高亮当前选中项；补充键盘焦点与
    `<= 760px` 窄屏响应式样式。

## 测试用例变更记录

- 新增：
  - `apps/cli/test/system-console.test.ts`：覆盖 TC-01（目录合并、消歧、7 态可用性、错误不降级）、TC-02（`readRawDefaultHubSwarmAlias`
    与 CLI 默认值四态含悬空/歧义）、TC-03（`refresh({ identityKeys })`、`local`/`legacy`
    零网络、授权与脱敏）。
  - `bundles/system-console/test/server.test.ts` &
    `bundles/system-console/test/mcp-view.test.tsx`：覆盖 TC-04（`console_swarms`
    / `console_refresh` 参数白名单校验与双入口客户端转发一致）。
  - `bundles/system-console/test/console.test.tsx`：覆盖 TC-05（持久切换栏、键盘交互、作用域徽章与
    `Connections`
    高亮）、TC-06（初始化四态与视口隔离、零配置写入与零 Session 干扰）、TC-07（`A → B`、`A → B → A`、旧
    `finally`
    与后台轮询竞态隔离）、TC-08（离线/无权限/过期/未观测/不支持状态与定向重试）、TC-09（仅改别名 / 目标消失 / 身份变化精确对账）。
- 修改：更新既有 `console.test.tsx` mock client 夹具以适配新增 `swarms()`
  端口方法（未删除或弱化任何既有断言）。
- 删除：无。
- 提交 commit：`ec03f83eab6d86508d3f6935665567d3010cbb12`

## 验证记录（验了哪些东西）

- `pnpm --filter @ipab/system-console test`：3 个测试文件、24 项测试全部通过。
- `apps/cli/test/system-console.test.ts`：32 项测试全部通过（含 builtin CAR
  `release-e2e`）。
- 根
  `pnpm check`：退出码 0（Prettier 格式校验、19 个 workspace 完整构建、publint、TypeScript 严格类型检查、全仓库 ESLint
  `--max-warnings=0`、`test-ci` 全部通过）。
- `code-review` 独立审阅：无高置信度 bug、竞态或安全缺陷。
